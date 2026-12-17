// Polar Night SOL — a deterministic hourly trend/momentum bot for agent-fun/bars-replay/v1.
//
// Idea: in a 3-day final window there is no time to wait for a slow signal, and no
// shorting, so the edge over buy-and-hold has to come from (a) concentrating in the
// strongest assets when the market is rising and (b) holding cash when it is not.
//
// Every 6 bars (first decision after 7 closes, or on the first tradable batch after
// a warm-up) each symbol is scored by trend strength:
//     score = log(close / EMA18(close)) + 0.5 * log(close / close up to 24 bars ago)
// The top 4 symbols with score > 0.001 are held; everything else is sold. A
// tighter 0.006 buffer and both 4- and 8-bar rebalances graded worse on dev.
//
// Gross exposure is regime-scaled off SOL's trailing (up to) 24-bar log return:
//   SOL up            -> up to 100% invested
//   SOL down < 3%     -> up to 42%
//   SOL down >= 3%    -> up to 20%
// and further scaled by average signal strength (full size only when the held
// scores average >= 0.02, floored at 28% of the regime gross). Within the book,
// weights are inverse-volatility (stdev of the last <=18 hourly log returns,
// floored) and capped at 23% of equity per symbol, under the 25% harness cap.
//
// Risk exits run every bar, independent of the rebalance clock: a position worth
// <= 96% of its cost, or <= 95% of its peak value since entry, is sold in full.
// Positions that drift above 26% of equity are trimmed back to 23% at a rebalance.
// Top-ups smaller than max($50, 1% of equity) are skipped so fees (~15 bps a side)
// are not churned away. Buys that depend on a same-reply sell are deferred one
// batch, because sell proceeds never fund a buy in the same reply.
//
// Fully deterministic: no clock, no environment, no randomness — only the bars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const EMA_SPAN = 18;
const LOOKBACK = 24;
const REBALANCE_EVERY = 6;
const FIRST_DECISION_SEQ = 6; // 7 closes of history before the first decision
const TOP_N = 4;
const SCORE_BUFFER = 0.001;
const MAX_WEIGHT = 0.23;
const TRIM_ABOVE = 0.26;
const STOP_LOSS = 0.96; // of cost
const TRAILING_STOP = 0.95; // of peak value
const MAX_SLIPPAGE_BPS = 150;

interface Series {
  closes: number[];
  ema: number;
}

const series = new Map<string, Series>();
/** Peak position value (quote units) since the position was first seen. */
const peakValue = new Map<string, bigint>();
let nextRebalance = FIRST_DECISION_SEQ;
/** Buys deferred one batch because this batch's sells must fill first. */
let pendingBuy: { want: string[]; gross: number } | null = null;

function pushClose(symbol: string, close: number): void {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: close };
    series.set(symbol, s);
  }
  s.closes.push(close);
  const alpha = 2 / (EMA_SPAN + 1);
  s.ema += alpha * (close - s.ema);
}

function score(symbol: string): number | null {
  const s = series.get(symbol);
  if (s === undefined || s.closes.length < 2) return null;
  const last = s.closes[s.closes.length - 1];
  const lb = Math.min(LOOKBACK, s.closes.length - 1);
  const then = s.closes[s.closes.length - 1 - lb];
  if (last <= 0 || then <= 0 || s.ema <= 0) return null;
  return Math.log(last / s.ema) + 0.5 * Math.log(last / then);
}

function volatility(symbol: string): number {
  const s = series.get(symbol);
  if (s === undefined) return 0.01;
  const h = s.closes.slice(-(EMA_SPAN + 1));
  if (h.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = 1; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

/** Gross exposure cap from the SOL regime and the strength of the held signals. */
function grossExposure(want: string[], scores: Map<string, number>): number {
  let gross = 1.0;
  const sol = series.get('SOL');
  if (sol !== undefined && sol.closes.length >= 2) {
    const lb = Math.min(LOOKBACK, sol.closes.length - 1);
    const r = Math.log(sol.closes[sol.closes.length - 1] / sol.closes[sol.closes.length - 1 - lb]);
    gross = r > 0 ? 1.0 : r > -0.03 ? 0.42 : 0.2;
  }
  if (want.length > 0) {
    const strength = want.reduce((a, s) => a + Math.max(scores.get(s) ?? 0, 0), 0) / want.length;
    gross *= Math.min(1.0, Math.max(0.28, strength / 0.02));
  }
  return gross;
}

/** Buy orders topping `want` up to inverse-volatility target weights. */
function buys(state: BarsState, want: string[], gross: number, excluded: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const targets = want.filter((s) => !excluded.has(s) && state.close(s) !== null);
  if (targets.length === 0) return orders;
  const invVol = new Map(targets.map((s) => [s, 1 / volatility(s)]));
  const total = [...invVol.values()].reduce((a, x) => a + x, 0);
  const equity = Number(state.equity);
  const minTopUp = Math.max(50_000_000, equity * 0.01); // $50 in micro-USDC, or 1% of equity
  let cash = state.cash;
  for (const symbol of targets) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const weight = Math.min(MAX_WEIGHT, (gross * (invVol.get(symbol) ?? 0)) / total);
    const target = weight * equity;
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const topUp = target - current;
    if (topUp <= minTopUp) continue;
    let amount = BigInt(Math.floor(topUp));
    if (amount > cash) amount = cash;
    if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    const impact = state.impactBps(symbol, amount);
    if (impact !== null && impact > 50n) continue; // pool too thin for this size
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onHello(state) {
    if (state.warmupBars > 0) nextRebalance = state.warmupBars;
  },
  onBatch(state, batch) {
    for (const bar of batch.bars) pushClose(bar.symbol, Number(bar.c));
    if (state.warmingUp) return [];

    // Track peak values; forget symbols no longer held.
    for (const symbol of [...peakValue.keys()]) {
      if (!state.positions.has(symbol)) peakValue.delete(symbol);
    }
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const peak = peakValue.get(symbol);
      if (peak === undefined || value > peak) peakValue.set(symbol, value);
    }

    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    // Risk exits, every bar.
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const peak = peakValue.get(symbol) ?? value;
      const stopped = Number(value) <= STOP_LOSS * Number(held.cost);
      const trailed = Number(value) <= TRAILING_STOP * Number(peak);
      if (stopped || trailed) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
      }
    }

    // Deferred buys from the previous batch's rebalance (its sells have filled).
    if (pendingBuy !== null) {
      const { want, gross } = pendingBuy;
      pendingBuy = null;
      return [...orders, ...buys(state, want, gross, exiting)].slice(0, state.hello.caps.max_orders_per_bar);
    }

    if (batch.seq < nextRebalance) return orders;
    nextRebalance = batch.seq + REBALANCE_EVERY;

    const scores = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const sc = score(symbol);
      if (sc !== null) scores.set(symbol, sc);
    }
    const ranked = [...scores.keys()].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || (a < b ? -1 : 1));
    const want = ranked.slice(0, TOP_N).filter((s) => (scores.get(s) ?? 0) > SCORE_BUFFER);
    const gross = grossExposure(want, scores);
    const equity = Number(state.equity);

    let sold = false;
    for (const [symbol, held] of state.positions) {
      if (exiting.has(symbol)) continue;
      if (!want.includes(symbol)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
        sold = true;
      } else {
        const value = Number(state.value(symbol, held.qty));
        if (value > TRIM_ABOVE * equity) {
          const keepFraction = (MAX_WEIGHT * equity) / value;
          const sellQty = (held.qty * BigInt(Math.floor((1 - keepFraction) * 1_000_000))) / 1_000_000n;
          if (sellQty > 0n) {
            orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sold = true;
          }
        }
      }
    }

    if (sold) {
      // Buy next batch, once the sell proceeds are actually in cash.
      pendingBuy = { want, gross };
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    return [...orders, ...buys(state, want, gross, exiting)].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
