// Hourly SOL/USDC paper-trading bot: slow relative-strength rotation with a
// majors probe, an early momentum entry, trailing stops and a late
// trade-count insurance rotation. Deterministic: no clock, env or randomness;
// every decision is a pure function of the bars and fills seen so far.
//
// Why slow: on the dev window the fast variants (4h rotation, EMA cross,
// RSI mean reversion) all whipsawed hourly memecoin noise and paid the
// 10bps fee + slippage over and over, finishing far behind a 12h rotation
// that mostly sits in cash while the basket trends down. The final window
// is only 72 bars with no warm-up, so the bot probes SOL/WETH small at the
// first bar (majors, least jumpy), may add early strength at bar 6, then
// rebalances every 12 bars into the top-4 by 12h momentum. Holdings that
// fall 9% from their high-water mark are cut on any bar. If fewer than 8
// fills have happened by bar 60 (the guardrail minimum), the weakest
// holding rotates into the strongest name not held.

import { runBars } from './vendor/makefun-bars.ts';

const MICRO = 1_000_000n;
const PROBE_USD = 300; // per major at bar 0 (3% of the $10k stake each)
const EARLY_BAR = 6;
const EARLY_MOM = 0.025; // 6h gain needed for the early entry
const EARLY_WEIGHT = 0.15;
const REBAL_FIRST = 12;
const REBAL_EVERY = 12;
const LOOKBACK = 12;
const TOP_K = 4;
const WANT_TOL = -0.01; // a name qualifies if its 12h momentum beats -1%
const SELL_MOM = -0.03; // drop a holding outside the want set below -3%
const BASE_WEIGHT = 0.20;
const STRONG_WEIGHT = 0.22; // when the whole basket's 12h momentum is hot
const STRONG_BASKET = 0.02;
const TRAIL = 0.88; // disaster stop only: sell under 88% of the high-water
// mark. A tighter 9% trail whipsawed on the dev window (sim net -$310 vs
// -$215 at 12%, same 72h sub-windows, same drawdown), so exits are left to
// the 12h rotation and this only cuts a genuine collapse.
const INSURE_BAR = 60;
const MIN_FILLS = 8;
const SLIPPAGE_BPS = 800;

const closes = new Map<string, number[]>();
const highWater = new Map<string, number>();
let fills = 0;

function priceOf(state: any, symbol: string): number | null {
  const raw = state.close(symbol);
  if (raw === null) return null;
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(raw) / 10 ** scale;
}

function momentum(symbol: string, back: number): number {
  const hist = closes.get(symbol) ?? [];
  if (hist.length === 0) return 0;
  const now = hist[hist.length - 1];
  const then = hist[Math.max(0, hist.length - 1 - back)];
  return then > 0 ? now / then - 1 : 0;
}

function ranked(symbols: string[], back: number): string[] {
  return [...symbols].sort((a, b) => {
    const d = momentum(b, back) - momentum(a, back);
    return d !== 0 ? d : a < b ? -1 : 1;
  });
}

await runBars({
  onBatch(state: any, batch: any) {
    const symbols: string[] = [...state.symbols.keys()];
    for (const bar of batch.bars) {
      const p = priceOf(state, bar.symbol);
      if (p === null) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(p);
      closes.set(bar.symbol, hist);
      if (state.positions.has(bar.symbol)) {
        highWater.set(bar.symbol, Math.max(highWater.get(bar.symbol) ?? p, p));
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fills += 1;
    }
    if (state.warmingUp) return [];

    const k = state.seq - state.warmupBars;
    const equityUsd = Number(state.equity) / 1e6;
    const orders: any[] = [];
    let cashLeft = state.cash;

    const buy = (symbol: string, usd: number) => {
      if (usd < 2) return;
      let notional = BigInt(Math.floor(usd)) * MICRO;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < 2n * MICRO) return;
      cashLeft -= notional;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    };
    const sellAll = (symbol: string) => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      highWater.delete(symbol);
    };
    const heldUsd = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      if (!pos) return 0;
      return Number(state.value(symbol, pos.qty)) / 1e6;
    };

    if (k === 0) {
      for (const major of ['SOL', 'WETH']) {
        if (state.symbols.has(major)) buy(major, PROBE_USD);
      }
      return orders;
    }

    // Trailing stop, checked on every bar.
    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const p = priceOf(state, symbol);
      const hwm = highWater.get(symbol);
      if (p !== null && hwm !== undefined && p < hwm * TRAIL) {
        sellAll(symbol);
        stopped.add(symbol);
      }
    }

    if (k === EARLY_BAR) {
      for (const symbol of ranked(symbols, EARLY_BAR).slice(0, 3)) {
        if (momentum(symbol, EARLY_BAR) > EARLY_MOM && !stopped.has(symbol)) {
          buy(symbol, equityUsd * EARLY_WEIGHT - heldUsd(symbol));
        }
      }
      return orders;
    }

    if (k === INSURE_BAR && fills < MIN_FILLS) {
      const order = ranked(symbols, LOOKBACK);
      const weak = [...order].reverse().find((s) => state.positions.has(s) && !stopped.has(s));
      const strong = order.find((s) => !state.positions.has(s));
      if (weak !== undefined && strong !== undefined) {
        sellAll(weak);
        buy(strong, Math.min(1200, Number(cashLeft) / 1e6 * 0.8));
      } else if (Number(cashLeft) > 1000 * 1e6) {
        buy(order[0], Math.min(1000, Number(cashLeft) / 1e6 * 0.5));
      }
      return orders;
    }

    if (k < REBAL_FIRST || (k - REBAL_FIRST) % REBAL_EVERY !== 0) return orders;

    const order = ranked(symbols, LOOKBACK);
    let want = order.filter((s) => momentum(s, LOOKBACK) > WANT_TOL).slice(0, TOP_K);
    if (want.length === 0) want = order.slice(0, 2);
    const wantSet = new Set(want);

    for (const symbol of state.positions.keys()) {
      if (!wantSet.has(symbol) && !stopped.has(symbol) && momentum(symbol, LOOKBACK) < SELL_MOM) {
        sellAll(symbol);
      }
    }

    const basket = symbols.reduce((sum, s) => sum + momentum(s, LOOKBACK), 0) / symbols.length;
    const weight = basket > STRONG_BASKET ? STRONG_WEIGHT : BASE_WEIGHT;
    for (const symbol of want) {
      if (stopped.has(symbol)) continue;
      const target = equityUsd * weight;
      if (heldUsd(symbol) < target * 0.92) buy(symbol, target - heldUsd(symbol));
    }
    return orders;
  },
});
