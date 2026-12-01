// Stocks race bot for make.fun stocks-race-24h-20261201-0400.
//
// Strategy: NVDA-focused adaptive pullback grid with bounce confirmation,
// written from scratch for the tokenized-stocks race.
//
// The race trades four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on
// 1-minute bars, starting with $1,000 of paper money. The stocks harness
// charges 10 bps fee + 5 bps slippage per side (2.5x the BTC race), so a
// $110 round trip costs ~32 bps. On the frozen 24h dev window the four
// assets all rose, but only NVDAX is volatile enough for a pullback grid to
// clear that cost: QQQX/SPYX are nearly flat (65-73% flat bars) and TSLAX's
// choppy first half traps the grid. A naive multi-asset grid loses money on
// dev; an NVDAX-only grid makes money. So this bot trades NVDAX only.
//
//   - Buys $110 lots on a pullback from the trailing 30-bar high. The
//     pullback size adapts to realised volatility: G = clamp(1.2 * SD of
//     10-minute returns over the last 30 bars, 8..30 bps), so it waits for a
//     real dip in quiet markets and demands a deeper one when wild.
//   - Only buys once the dip is bouncing: the close must also sit at least
//     3 bps above the trailing 10-bar low, so it does not catch a falling
//     knife.
//   - Holds at most 4 lots at once ($440). The harness caps a position at
//     50% of equity ($500 of the $1,000 start), so 4 lots is the most that
//     always fits; the buy also checks state.weightRoom() before ordering.
//   - Sells a lot at +35 bps from its actual fill price, or after 120 bars
//     if it is back above entry + 5 bps, or after 240 bars whatever the
//     price (frees the slot).
//   - Sells whole lots only. The stocks minimum notional is $1, so a single
//     lot always clears it — no top-up logic is needed.
//
// Everything is a pure function of the bars and the fills: no clock, no
// environment, no Math.random. Lots are tracked from the harness's own fill
// reports, matched by client_id, so a rejected order never creates a
// phantom position.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'NVDAX';
// $110 per lot in quote units (quote_scale 6).
const LOT_NOTIONAL = 110_000_000n;
// At most 4 lots of $110 ($440) — always under the 50%-of-equity cap.
const MAX_LOTS = 4;
// Pullback grid, in bps: G = clamp(G_MULT * SD(10-min returns), G_MIN, G_MAX).
const G_MIN = 8;
const G_MAX = 30;
const G_MULT = 1.2;
const VOL_WINDOW = 30;
const TRAIL_HIGH_BARS = 30;
const TRAIL_LOW_BARS = 10;
const BOUNCE_BPS = 3;
const TARGET_BPS = 35;
const SOFT_EXIT_BARS = 120;
const SOFT_EXIT_BPS = 5;
const HARD_EXIT_BARS = 240;
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  qty: bigint;
  /** Fill price, raw units at price_scale 7. */
  entry: number;
  /** Index into closes[] of the bar the buy was decided on. */
  bar: number;
}

interface Pending {
  kind: 'buy' | 'sell';
  /** Lots a pending sell covers (whole lots, oldest first). Empty for a buy. */
  lots: Lot[];
  /** Closes-index the order was decided on. */
  bar: number;
}

/** NVDAX closes, raw units, one per batch that carried an NVDAX bar. */
const closes: number[] = [];
const lots: Lot[] = [];
const pending = new Map<string, Pending>();

function popSd(values: number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  const mean = values.reduce((a, x) => a + x, 0) / n;
  return Math.sqrt(values.reduce((a, x) => a + (x - mean) * (x - mean), 0) / n);
}

await runBars({
  onBatch(state: BarsState, batch) {
    // 1. Fold in this batch's NVDAX bar (a batch with no NVDAX bar trades nothing).
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c));
      fresh = true;
    }

    // 2. Reconcile the previous batch's orders against their fill reports.
    // (Before the fresh-bar check: a gap batch still carries fills.)
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (p === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: no lot changes hands
      if (p.kind === 'buy') {
        lots.push({ qty: BigInt(fill.qty), entry: Number(fill.price), bar: p.bar });
      } else {
        for (const lot of p.lots) {
          const at = lots.indexOf(lot);
          if (at !== -1) lots.splice(at, 1);
        }
      }
    }

    const i = closes.length - 1;
    if (!fresh || i < TRAIL_HIGH_BARS || state.warmingUp) return [];
    const cur = closes[i];
    const hi = Math.max(...closes.slice(i - TRAIL_HIGH_BARS, i + 1));
    const lo = Math.min(...closes.slice(i - TRAIL_LOW_BARS, i + 1));

    // Adaptive grid from realised volatility: SD of 10-minute log returns.
    let sd = 10;
    if (i >= VOL_WINDOW + 10) {
      const r10: number[] = [];
      for (let j = i - (VOL_WINDOW - 10); j <= i; j++) {
        r10.push(Math.log(closes[j] / closes[j - 10]) * 1e4);
      }
      sd = popSd(r10);
    }
    const grid = Math.max(G_MIN, Math.min(G_MAX, G_MULT * sd));

    // 3. Exits first: the oldest lot that hits its exit sells (one sell per bar).
    for (const lot of lots) {
      const age = i - lot.bar;
      const exit =
        cur >= lot.entry * (1 + TARGET_BPS / 1e4) ||
        (age > SOFT_EXIT_BARS && cur >= lot.entry * (1 + SOFT_EXIT_BPS / 1e4)) ||
        age > HARD_EXIT_BARS;
      if (!exit) continue;
      const id = `s${batch.seq}`;
      pending.set(id, { kind: 'sell', lots: [lot], bar: i });
      return [{ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput];
    }

    // 4. Entry: pullback from the trailing high, confirmed by a bounce off the low.
    // The 50% position cap is enforced via weightRoom(): a buy may only spend
    // what the cap still allows, and only while cash covers a full lot.
    if (
      lots.length < MAX_LOTS &&
      state.cash >= LOT_NOTIONAL &&
      state.weightRoom(SYMBOL) >= LOT_NOTIONAL &&
      cur <= hi * (1 - grid / 1e4) &&
      cur >= lo * (1 + BOUNCE_BPS / 1e4)
    ) {
      const id = `b${batch.seq}`;
      pending.set(id, { kind: 'buy', lots: [], bar: i });
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput];
    }
    return [];
  },
});
