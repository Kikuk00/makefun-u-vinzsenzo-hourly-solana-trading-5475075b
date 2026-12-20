// Dip-and-floor: a 30% equal-weight floor across all seven assets from the first
// tradable bar, plus a mean-reversion sleeve that concentrates to ~90% in the
// four most oversold assets (24h return below -2.5%) when a dip is on offer.
//
// Why this shape (72h final window, no warm-up, must beat buy-and-hold):
//   - The floor participates from hour one, so a steady rally is not watched
//     from cash, and its seven opening buys put the 8-trade guardrail in reach
//     immediately. 30% (not 100%) caps the damage if the window opens with a
//     crash like the dev window did (-10% average in the first day).
//   - Every 12h from bar 24 the bot re-reads 24h returns. Assets down more
//     than 2.5% over 24h are dip candidates; the four worst get the sleeve
//     (equal weights, capped under the 25% max-weight cap). When no dip
//     qualifies, the target falls back to the 30% floor, so recovered dip
//     positions are sold back down and the proceeds wait in cash.
//   - A trailing stop (close 8% under the peak close since the position was
//     opened) zeroes a symbol's target until the next scheduled rebalance:
//     a dip that keeps crashing is cut, not averaged into.
//   - Orders are banded: nothing trades unless it is at least 2% of equity
//     away from target, which keeps fee (10bps) + slippage (5bps) + pool
//     impact from eating the edge. The target is re-sent on the bar after a
//     rebalance so sell proceeds (which never fund same-reply buys) can be
//     deployed one bar later instead of twelve.
//   - Trade-count insurance: if fewer than 8 fills have landed by bar 60 the
//     floor target is forced, and by bar 66 a flat target is forced, so the
//     minimum-trades guardrail cannot be missed in a quiet window.
//   - max_slippage_bps is 300: wide enough that ordinary hourly gaps fill,
//     tight enough to refuse a fill into a liquidity hole. A refused order is
//     naturally retried while its target stands.
// Deterministic: no clock, no environment, no randomness; float64 + - * / only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FLOOR_EXPOSURE = 0.3; // equal-weight floor across the universe
const DIP_EXPOSURE = 0.9; // sleeve exposure when a dip qualifies
const DIP_MAX_WEIGHT = 0.24; // stay under the 25% max-weight cap
const DIP_TOP_N = 4;
const LOOKBACK_BARS = 24;
const DIP_THRESHOLD = -0.025; // 24h return below this is a dip candidate
const REBALANCE_BARS = 12;
const TRAILING_STOP = 0.08;
const BAND_FRACTION = 0.02; // no trade smaller than 1.5% of equity
const MAX_SLIPPAGE_BPS = 300;

/** Close history per symbol, in USDC per unit. */
const closes = new Map<string, number[]>();
/** Peak close per held symbol since it was first seen held. */
const peaks = new Map<string, number>();
/** Symbols stopped out, held at zero target until the next scheduled rebalance. */
const stopped = new Set<string>();
/** Current target weights (fraction of equity) by symbol. */
let target = new Map<string, number>();
let filledTrades = 0;

function floorTarget(state: BarsState): Map<string, number> {
  const w = FLOOR_EXPOSURE / state.hello.symbols.length;
  return new Map(state.hello.symbols.map((s) => [s.symbol, w]));
}

function scheduledTarget(state: BarsState): Map<string, number> {
  const scored: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = closes.get(symbol);
    if (h === undefined || h.length <= LOOKBACK_BARS) continue;
    scored.push({ symbol, ret: h[h.length - 1]! / h[h.length - 1 - LOOKBACK_BARS]! - 1 });
  }
  // Worst first; ties keep universe order (stable sort).
  scored.sort((a, b) => a.ret - b.ret);
  const dip = scored.filter((x) => x.ret < DIP_THRESHOLD).slice(0, DIP_TOP_N);
  if (dip.length === 0) return floorTarget(state);
  const w = Math.min(DIP_MAX_WEIGHT, DIP_EXPOSURE / dip.length);
  return new Map(dip.map((x) => [x.symbol, w]));
}

function ordersTowardTarget(state: BarsState): OrderInput[] {
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const band = BigInt(Math.floor(Number(state.equity) * BAND_FRACTION));
  const orders: OrderInput[] = [];

  // Sells first: trim or exit anything above its target by more than the band.
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) continue;
    const value = state.value(symbol, held.qty);
    if (value === 0n) continue;
    const want = BigInt(Math.floor(Number(state.equity) * (target.get(symbol) ?? 0)));
    if (value - want <= band) continue;
    const sellQty = want === 0n ? held.qty : (held.qty * (value - want)) / value;
    if (sellQty === 0n) continue;
    orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (orders.length >= caps.max_orders_per_bar) return orders;
  }

  // Buys: spend existing cash only (sell proceeds land next bar and the
  // re-sent target deploys them then), capped by the weight room.
  let cash = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (orders.length >= caps.max_orders_per_bar) break;
    const want = BigInt(Math.floor(Number(state.equity) * (target.get(symbol) ?? 0)));
    if (want === 0n || state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    let spend = want - value;
    if (spend <= band) continue;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cash) spend = cash;
    if (spend <= band || spend < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    const priceScale = new Map(state.hello.symbols.map((s) => [s.symbol, s.price_scale]));
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c) / 10 ** priceScale.get(bar.symbol)!);
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const i = batch.seq - state.warmupBars; // bars since trading opened

    // Trailing stop, read hourly.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      const h = closes.get(symbol);
      if (held === undefined || h === undefined || h.length === 0) {
        peaks.delete(symbol);
        continue;
      }
      const last = h[h.length - 1]!;
      const peak = Math.max(peaks.get(symbol) ?? last, last);
      peaks.set(symbol, peak);
      if (last < peak * (1 - TRAILING_STOP) && (target.get(symbol) ?? 0) > 0) {
        target.set(symbol, 0);
        stopped.add(symbol);
      }
    }

    const isSchedule = i >= LOOKBACK_BARS && (i - LOOKBACK_BARS) % REBALANCE_BARS === 0;
    const isRetry = i === 1 || (i > LOOKBACK_BARS && (i - LOOKBACK_BARS - 1) % REBALANCE_BARS === 0);
    if (i === 0) {
      target = floorTarget(state);
      return ordersTowardTarget(state);
    }
    if (isSchedule) {
      stopped.clear();
      peaks.clear();
      target = scheduledTarget(state);
      return ordersTowardTarget(state);
    }
    if (i === 60 && filledTrades < 8) {
      target = floorTarget(state);
      return ordersTowardTarget(state);
    }
    if (i === 66 && filledTrades < 8) {
      target = new Map();
      return ordersTowardTarget(state);
    }
    if (isRetry || stopped.size > 0) return ordersTowardTarget(state);
    return [];
  },
});
