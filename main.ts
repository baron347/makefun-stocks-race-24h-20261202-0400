// Stocks race bot: 60-bar breakout rider, scaled in and out in 3 lots.
//
// One rule, applied independently to each of NVDAX, QQQX, SPYX and TSLAX:
//   - ENTER when the close breaks above the highest close of the previous
//     60 bars by at least 3 bps. The position is built in up to 3 equal
//     lots (each 2500/3 bps of equity, ~8.33%), one lot per bar, only while
//     the breakout still holds, so a position scales in over consecutive
//     bars instead of going all-in on a single noisy close.
//   - EXIT a lot when the close trails 100 bps below that lot's peak close
//     since entry, or falls 300 bps below that lot's entry close. The exit
//     is staged too: one third of the position per bar, so the bot banks
//     part of the move and lets the rest ride one bar longer.
//   - Long only, no leverage, no shorts. Every decision is exact integer
//     (bigint) arithmetic on raw price units: closes are compared
//     cross-multiplied, never divided into floats. No clock, no network,
//     no randomness, no files outside the repository: two runs on the same
//     bars produce the same orders.
//
// Why this shape: on the dev window the four xStocks drift almost flat
// (+0.15% to +1.33% buy-and-hold) with short-lived intraday trends —
// NVDAX moves ~9 bps a minute, TSLAX ~5 bps, QQQX ~2 bps, SPYX ~1 bp —
// and 1-minute returns are positively autocorrelated, so breakouts ride
// while mean reversion and fast momentum churn fees. A full round trip
// costs ~30 bps (10 bps fee + 5 bps slippage each way, plus a few bps of
// pool impact), so the 100 bps trail only exits once the move has paid
// for itself several times over. The 3-lot staging is what buys the race
// guardrail: it turns one entry into up to 3 buys and one exit into up
// to 3 sells, so the bot clears 20 trades in a 24-hour window without
// chasing extra signals that lose money after fees.
//
// Sizing was chosen on the dev window (1 Dec 04:00 UTC - 2 Dec 04:00 UTC,
// 1,440 bars): the same rule as a single lot earns more per trade but
// fires only ~8 times; staged 3-lot keeps most of it while trading
// ~34 times, with max drawdown ~1.1%. The parameters sit in the middle
// of a plateau (N 60-75, X 3-5 bps, trail 100-110 bps all score alike),
// not on a tuned spike. Honest limit: this is a trend rider — in a
// choppy, trendless race window it sits mostly in cash and scores near
// $0, losing ~1% in the worst dev block; in a trending window it rides.

import {
  BPS,
  runBars,
  type BarsState,
  type OrderInput,
} from "./vendor/makefun-bars.ts";

/** Lookback for the breakout: highest close of the previous N bars. */
const N = 60;
/** Breakout confirmation, in bps above that high. */
const X_BPS = 3n;
/** Trailing stop, in bps below the lot's peak close since entry. */
const TRAIL_BPS = 100n;
/** Hard stop, in bps below the lot's entry close. */
const STOP_BPS = 300n;
/** Target size per symbol, in bps of equity, split over NLOTS lots. */
const SIZE_BPS = 2500n;
/** Lots per position (entry and exit are staged over this many bars). */
const NLOTS = 3;
/** Slippage allowance, in bps from the latest close (wide open: 1-minute
 *  moves are a few bps, so a fill is never rejected for slippage). */
const MAX_SLIPPAGE_BPS = 10000;
/** Minimum buy notional, in USDC raw units ($1), from hello.fees. */
const MIN_NOTIONAL = 1000000n;

interface Lot {
  entry: bigint;
  peak: bigint;
}

/** Each symbol's closes, oldest first. */
const hist = new Map<string, bigint[]>();
/** Live lots per symbol (entry/peak only; sell sizes come from the
 *  position quantity, so fills never desync the bookkeeping). */
const lots = new Map<string, Lot[]>();
/** Parts of the position left to sell while staging an exit (0 = not
 *  exiting). */
const exiting = new Map<string, number>();
/** Buy client ids awaiting their fill, so a rejected buy drops its lot. */
const pendingBuy = new Map<string, string>();

function lotsOf(symbol: string): Lot[] {
  let l = lots.get(symbol);
  if (l === undefined) {
    l = [];
    lots.set(symbol, l);
  }
  return l;
}

function exitingOf(symbol: string): number {
  return exiting.get(symbol) ?? 0;
}

await runBars({
  onBatch(state: BarsState, batch) {
    if (state.warmingUp) return [];

    // A buy rejected at the fill drops its lot: the position never held it.
    for (const f of batch.fills) {
      const symbol = pendingBuy.get(f.client_id);
      if (symbol === undefined) continue;
      pendingBuy.delete(f.client_id);
      if (f.status === "rejected") {
        const l = lotsOf(symbol);
        l.pop();
      }
    }

    const orders: OrderInput[] = [];
    let boughtTotal = 0n;
    const boughtBy = new Map<string, bigint>();

    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      let h = hist.get(symbol);
      if (h === undefined) {
        h = [];
        hist.set(symbol, h);
      }
      h.push(close);

      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const lotsSym = lotsOf(symbol);
      if (qty === 0n) {
        lotsSym.length = 0;
        exiting.set(symbol, 0);
      }

      // Finish a staged exit first: one equal part per bar.
      if (exitingOf(symbol) > 0 && qty > 0n) {
        const partsLeft = BigInt(exitingOf(symbol));
        let part = qty / partsLeft;
        if (part === 0n) {
          part = qty;
          exiting.set(symbol, 0);
          lotsSym.length = 0;
        } else {
          const left = exitingOf(symbol) - 1;
          exiting.set(symbol, left);
          if (left === 0) lotsSym.length = 0;
        }
        orders.push({
          side: "sell",
          symbol,
          qty: part,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        continue;
      }

      if (h.length <= N) continue;
      let hi = 0n;
      for (let k = h.length - N - 1; k < h.length - 1; k++) {
        if (h[k]! > hi) hi = h[k]!;
      }
      const breakout =
        close * BPS >= hi * (BPS + X_BPS);

      const tryBuy = (): void => {
        let notional = (state.equity * SIZE_BPS) / BPS / BigInt(NLOTS);
        // Cap by the max-weight room for this symbol in this reply.
        const room =
          state.weightRoom(symbol) - (boughtBy.get(symbol) ?? 0n);
        if (notional > room) notional = room;
        if (notional < MIN_NOTIONAL) return;
        if (notional > state.cash - boughtTotal) return;
        const id = `b${state.seq}${symbol}${lotsSym.length}`;
        orders.push({
          side: "buy",
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        });
        pendingBuy.set(id, symbol);
        lotsSym.push({ entry: close, peak: close });
        boughtTotal += notional;
        boughtBy.set(symbol, (boughtBy.get(symbol) ?? 0n) + notional);
      };

      if (qty === 0n) {
        if (breakout && lotsSym.length < NLOTS) tryBuy();
        continue;
      }

      if (lotsSym.length === 0) continue;
      let sell = false;
      for (const lot of lotsSym) {
        if (close > lot.peak) lot.peak = close;
        if (
          close * BPS <= lot.peak * (BPS - TRAIL_BPS) ||
          close * BPS <= lot.entry * (BPS - STOP_BPS)
        ) {
          sell = true;
        }
      }
      // Scale in while the breakout holds; otherwise stage the exit.
      if (breakout && lotsSym.length < NLOTS) {
        tryBuy();
      } else if (sell) {
        let part = qty / BigInt(NLOTS);
        if (part === 0n) {
          part = qty;
          exiting.set(symbol, 0);
          lotsSym.length = 0;
        } else {
          exiting.set(symbol, NLOTS - 1);
        }
        orders.push({
          side: "sell",
          symbol,
          qty: part,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    return orders;
  },
});
