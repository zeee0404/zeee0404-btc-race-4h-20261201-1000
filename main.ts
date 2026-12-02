// cbBTC 1-minute scalping bot for btc-race-4h-20261201-1000.
//
// Design: a long-biased "core + churn" scalper, built for a 4-hour race that
// needs at least 20 trades with max drawdown <= 25%, on 1-minute bars where
// every order fills at the next bar's open and a full round trip costs
// ~15-19 bps (4 bps fee + 2 bps slippage + constant-product impact).
//
// The dev window (24 h before the open) is a slow grind up (+2.9%) with
// 1-minute returns that are slightly positively autocorrelated (lag-1
// +0.11): dips keep dipping and breakouts keep running for a bar or two.
// Pure mean reversion and pure EMA-crossover momentum both lose money
// after costs on that window (the kit's ema-cross baseline: -$74, 56
// trades). What works is staying long almost all the time to bank the
// drift, and churning a small satellite for the trade count:
//
//   - Core: 7 slices of $100, bought one per bar from the start and then
//     held to the end. This is the drift engine: ~$700 stays invested.
//   - Churn: up to 3 slices of $100, bought on a breakout (close at or
//     above the highest close of the previous 10 bars, riding the positive
//     autocorrelation) or on a dip (close at least 8 bps below the highest
//     close of the previous 5 bars) and sold on a tight take-profit
//     (+50 bps), a tight stop (-40 bps), or a 45-bar time stop. Each churn
//     cycle is 2 trades. The dip entry keeps the churn cycling in flat or
//     falling windows where no breakout fires, which is what holds the
//     20-trade minimum there.
//   - Crash guard: if the whole position is down 200 bps or more on cost,
//     sell everything, sit out 60 bars, and only rebuild when the fast EMA
//     is back above the slow EMA. Caps the damage in a falling race window.
//   - A sell is always topped up so its value at the latest close is at
//     least $102: a lone $100 slice sold at a loss would fall under the
//     $100 minimum notional and be rejected.
//
// All decisions are functions of the bars seen so far only: no clock, no
// randomness, no environment, no network. EMAs run in float64 (IEEE 754,
// deterministic); money math is bigint. One order per reply at most.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 = 100,000,000 quote units (the minimum buy notional). */
const SLICE = 100_000_000n;
/** Core slices: $700 that stays invested to bank the drift. */
const CORE_SLICES = 7;
/** Churn slices on top of the core: $300 that cycles for trade count. */
const CHURN_MAX = 3;
/** Take profit on a churn slice, in bps over its own cost. */
const TP_BPS = 50n;
/** Stop loss on a churn slice, in bps under its own cost. */
const SL_BPS = -40n;
/** A churn slice is sold whatever its PnL once it is this old (bars). */
const MAX_HOLD_BARS = 45;
/** Whole-position loss (bps on cost) that triggers the crash guard. */
const CRASH_BPS = -200n;
/** Bars to sit out after a crash-guard exit before buying again. */
const COOLDOWN_BARS = 60;
/** Breakout lookback: buy churn when the close is at/above the highest close of the previous N bars. */
const BREAKOUT_BARS = 10;
/** Dip entry: buy churn when the close is at least this many bps below the highest close of the previous 5 bars. */
const DIP_BPS = 8;
/** A sell order must be worth at least this at the latest close ($102 > the $100 minimum). */
const MIN_SELL_VALUE = 102_000_000n;
/** Max slippage vs the latest close, 1% (fills normally land within ~5 bps of it). */
const MAX_SLIPPAGE_BPS = 100;
const FAST_SPAN = 8;
const SLOW_SPAN = 30;

interface Slice {
  qty: bigint;
  cost: bigint;
  /** Batch seq at which the buy filled. */
  bar: number;
}

const slices: Slice[] = [];
/** Recent closes, oldest first (at most BREAKOUT_BARS + 1 entries). */
const closes: number[] = [];
let emaFast: number | null = null;
let emaSlow: number | null = null;
/** Seq of the last crash-guard exit; -1e9 while none has happened. */
let crashBar = -1_000_000_000;

/** Basis points of (value - cost) / cost, truncated toward zero. */
function bpsOf(value: bigint, cost: bigint): bigint {
  if (cost <= 0n) return 0n;
  return ((value - cost) * 10_000n) / cost;
}

/** The slice a pending sell order is exiting (set when the order is sent, cleared on its fill). */
let pendingSellSlice: Slice | null = null;

/**
 * Remove qty from the slice list, starting at `from` (the slice a sell is
 * exiting), then the slices after it, then the ones before it, scaling each
 * slice's cost pro-rata. Falls back to the oldest slice when `from` is gone.
 */
function removeQty(qty: bigint, from: Slice | null): void {
  let rem = qty;
  const start = from !== null ? slices.indexOf(from) : -1;
  const order: Slice[] = start >= 0 ? [...slices.slice(start), ...slices.slice(0, start)] : [...slices];
  for (const s of order) {
    if (rem <= 0n) break;
    const take = rem < s.qty ? rem : s.qty;
    s.cost = (s.cost * (s.qty - take)) / s.qty;
    s.qty -= take;
    rem -= take;
  }
  for (let i = slices.length - 1; i >= 0; i--) {
    if (slices[i]!.qty === 0n) slices.splice(i, 1);
  }
}

/**
 * The qty to sell to exit slice `s`: its own qty, topped up from later
 * slices (then the earliest ones) until the order is worth at least
 * MIN_SELL_VALUE at the latest close (a losing $100 slice alone would fall
 * under the $100 minimum notional and be rejected). The top-up size uses
 * the universe's real scales from hello, not a guessed price scale.
 */
function sellQtyFor(state: BarsState, s: Slice): bigint {
  const close = state.close(SYMBOL);
  if (close === null) return s.qty;
  const sym = state.symbols.get(SYMBOL);
  const qtyScale = sym !== undefined ? sym.qty_scale : 8;
  const priceScale = sym !== undefined ? sym.price_scale : 5;
  const quoteScale = state.hello.capital.quote_scale;
  // qty for `need` quote units at `close`, rounded up:
  // value = qty * close * 10^quote_scale / 10^(qty_scale + price_scale).
  const qtyFor = (need: bigint): bigint =>
    (need * 10n ** BigInt(qtyScale + priceScale) + close * 10n ** BigInt(quoteScale) - 1n) /
    (close * 10n ** BigInt(quoteScale));
  let qty = s.qty;
  let value = state.value(SYMBOL, qty);
  if (value >= MIN_SELL_VALUE) return qty;
  const idx = slices.indexOf(s);
  const later = idx >= 0 ? slices.slice(idx + 1) : [];
  const earlier = idx >= 0 ? slices.slice(0, idx) : slices;
  for (const t of [...later, ...earlier]) {
    if (value >= MIN_SELL_VALUE) break;
    const take = qtyFor(MIN_SELL_VALUE - value);
    const add = take < t.qty ? take : t.qty;
    qty += add;
    value = state.value(SYMBOL, qty);
  }
  return qty;
}

await runBars({
  onBatch(state, batch) {
    // Fold this batch's fills into the slice book before deciding. Fills
    // arrive even on a bar the symbol gaps, so this runs before the bar check.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL) continue;
      if (f.status !== 'filled') {
        if (f.side === 'sell') pendingSellSlice = null;
        continue;
      }
      if (f.side === 'buy') {
        slices.push({ qty: BigInt(f.qty), cost: BigInt(f.notional_quote_units), bar: batch.seq });
      } else {
        removeQty(BigInt(f.qty), pendingSellSlice);
        pendingSellSlice = null;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);

    // Indicators over closes (warm-up bars included, like the baselines).
    const prevCloses = closes.slice();
    closes.push(close);
    if (closes.length > BREAKOUT_BARS + 1) closes.shift();
    if (emaFast === null) emaFast = close;
    else emaFast += (2 / (FAST_SPAN + 1)) * (close - emaFast);
    if (emaSlow === null) emaSlow = close;
    else emaSlow += (2 / (SLOW_SPAN + 1)) * (close - emaSlow);

    if (state.warmingUp) return [];

    const up = emaFast !== null && emaSlow !== null && emaFast > emaSlow;
    const scoredBars = state.seq - state.warmupBars;
    const coolingDown = state.seq - crashBar < COOLDOWN_BARS;
    const orders: (BuyInput | SellInput)[] = [];
    const buySlice = (): void => {
      const stake = state.cash < SLICE ? state.cash : SLICE;
      if (stake >= SLICE) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    };

    if (slices.length > 0) {
      const totalQty = slices.reduce((a, s) => a + s.qty, 0n);
      const totalCost = slices.reduce((a, s) => a + s.cost, 0n);
      const totalValue = state.value(SYMBOL, totalQty);

      // Crash guard: whole position down 200 bps or more on cost.
      if (totalCost > 0n && bpsOf(totalValue, totalCost) <= CRASH_BPS) {
        crashBar = state.seq;
        pendingSellSlice = slices[0] ?? null;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }

      // Churn exits: take-profit, stop-loss, or time stop on a churn slice.
      const churn = slices.slice(CORE_SLICES);
      for (const s of churn) {
        const sp = bpsOf(state.value(SYMBOL, s.qty), s.cost);
        if (sp >= TP_BPS || sp <= SL_BPS || state.seq - s.bar >= MAX_HOLD_BARS) {
          pendingSellSlice = s;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQtyFor(state, s), max_slippage_bps: MAX_SLIPPAGE_BPS });
          return orders;
        }
      }

      // Build the core first, one $100 slice per bar.
      if (slices.length < CORE_SLICES) {
        if (!coolingDown) buySlice();
        return orders;
      }

      // Buy a churn slice on a breakout (close at/above the highest close
      // of the previous BREAKOUT_BARS bars) or on a dip (close at least
      // DIP_BPS below the highest close of the previous 5 bars). The dip
      // entry keeps the churn cycling in flat or falling windows where no
      // breakout fires, which is what holds the 20-trade minimum there.
      if (churn.length < CHURN_MAX && !coolingDown && prevCloses.length > 0) {
        const refHigh = Math.max(...prevCloses.slice(-BREAKOUT_BARS));
        const ref5 = Math.max(...prevCloses.slice(-5));
        const dipBps = ((close - ref5) / ref5) * 10_000;
        if (close >= refHigh || dipBps <= -DIP_BPS) buySlice();
      }
      return orders;
    }

    // Flat: start (or restart) the core. Right after the open, or after a
    // crash-guard exit once the trend is up again.
    if (!coolingDown && (up || scoredBars < 2)) buySlice();
    return orders;
  },
});
