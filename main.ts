// Hourly SOL/USDC paper-trading entry for agent-fun/bars-replay/v1.
//
// Strategy (deterministic, long only, no network, no clock, no randomness):
// cross-sectional relative momentum over the whole 1h universe (SOL is one of
// seven symbols the harness replays), rebalanced every 8 traded bars.
//
//   - Score per symbol from its own closes only (no lookahead: a decision on
//     bar k fills at bar k+1's open under the harness latency model):
//       0.45 * return(6h) + 0.35 * return(12h) + 0.20 * return(24h)
//       - 0.25 * hourly-return volatility over the last 12 bars.
//     The 24h horizon falls back to the longest history available early on,
//     and the first decision is made after 12 closes (half a day) instead of
//     idling for a full day of a 72-bar final window or chasing 6h noise.
//   - Target: the top 4 symbols by score. Each new position is sized at 23%
//     of equity (under the 25% max-weight cap), so a full book is ~92%
//     invested and more concentrated than buy-and-hold's equal slices.
//     When a target symbol's score is not positive the book goes defensive:
//     that slot is bought at only 5% of equity, keeping exposure low in a
//     falling tape (where cash beats buy-and-hold) while still holding a
//     probe in the relative strongest names if the tape turns.
//   - Between rebalances a position is sold early only on a hard stop: worth
//     at most 92% of its cost (fees included) at a close, or down at least
//     6% over the trailing 12 bars. This caps single-name damage well inside
//     the 25% max-drawdown guardrail without churn: round-trip fees,
//     slippage and pool impact together cost roughly 0.6%, so trading more
//     often than every 8 bars would mostly pay the market model.
//   - Sells decided at a rebalance fill at the next open; the buys that
//     replace them are sent on the following bar, once the proceeds are
//     actually in cash (a sell never funds a buy in the same reply).
//   - No new buys after traded bar 64: the final window is 72 hourly bars,
//     so a position opened later would pay full round-trip costs for only a
//     few bars of exposure before the end-of-window flatten.
//   - Orders cap slippage at 150 bps past the decision close, so a fill into
//     a liquidity gap is refused rather than taken at any price. Warm-up
//     bars (if the harness sends any) only build history; nothing trades
//     until the scored window starts, and the schedule counts traded bars.
//
// vendor/makefun-bars.ts is the kit's bars-replay/v1 shim, copied unchanged;
// it owns the stdin/stdout line protocol and keeps account state current.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const REBALANCE_EVERY = 8;
const FIRST_DECISION_BAR = 11; // traded-bar index; 12 closes seed the 6h/12h horizons
const LAST_BUY_BAR = 64;
const FULL_WEIGHT_BPS = 2300n;
const DEFENSIVE_WEIGHT_BPS = 500n;
const MAX_SLIPPAGE_BPS = 150;
const STOP_NUM = 92n; // sell when value <= 92% of cost
const STOP_DEN = 100n;
const CRASH_12H = -0.06;

const closes = new Map<string, number[]>();
/** Symbols to buy on this bar, chosen at the previous bar's rebalance (after its sells filled). */
let pendingBuys: { symbol: string; weightBps: bigint }[] | null = null;

function ret(history: number[], bars: number): number {
  const now = history[history.length - 1]!;
  const back = Math.min(bars, history.length - 1);
  const then = history[history.length - 1 - back]!;
  return then > 0 ? now / then - 1 : 0;
}

function volatility(history: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, history.length - 12); i < history.length; i++) {
    const prev = history[i - 1]!;
    if (prev > 0) rets.push(history[i]! / prev - 1);
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function score(history: number[]): number {
  return 0.45 * ret(history, 6) + 0.35 * ret(history, 12) + 0.2 * ret(history, 24) - 0.25 * volatility(history);
}

function buys(state: BarsState, wanted: { symbol: string; weightBps: bigint }[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const coming = wanted.filter((w) => !state.positions.has(w.symbol) && state.close(w.symbol) !== null);
  if (coming.length === 0) return [];
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (const { symbol, weightBps } of coming) {
    if (orders.length >= caps.max_orders_per_bar) break;
    if (state.positions.size + orders.length >= caps.max_open_positions) break;
    let slice = (weightBps * state.equity) / BPS;
    const room = state.weightRoom(symbol);
    if (slice > room) slice = room;
    const cashShare = cash / BigInt(coming.length - orders.length);
    if (slice > cashShare) slice = cashShare;
    if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const history = closes.get(bar.symbol) ?? [];
      history.push(Number(bar.c));
      closes.set(bar.symbol, history);
    }
    if (state.warmingUp) return [];
    const tradedBar = batch.seq - state.warmupBars;
    const { caps } = state.hello;

    // Buys deferred from last bar's rebalance, now that sell proceeds are cash.
    if (pendingBuys !== null) {
      const wanted = pendingBuys;
      pendingBuys = null;
      if (tradedBar <= LAST_BUY_BAR) return buys(state, wanted);
      return [];
    }

    const isRebalance = tradedBar >= FIRST_DECISION_BAR && (tradedBar - FIRST_DECISION_BAR) % REBALANCE_EVERY === 0;

    if (!isRebalance) {
      // Hard stops only between rebalances.
      const sells: SellInput[] = [];
      for (const [symbol, held] of state.positions) {
        const history = closes.get(symbol);
        const stopped = state.value(symbol, held.qty) * STOP_DEN <= held.cost * STOP_NUM;
        const crashed = history !== undefined && history.length > 12 && ret(history, 12) <= CRASH_12H;
        if (stopped || crashed) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return sells.slice(0, caps.max_orders_per_bar);
    }

    // Rank every symbol with enough history; ties keep universe order (stable sort).
    const ranked = state.hello.symbols
      .map(({ symbol }) => ({ symbol, history: closes.get(symbol) }))
      .filter((x): x is { symbol: string; history: number[] } => x.history !== undefined && x.history.length >= 7)
      .map((x) => ({ symbol: x.symbol, score: score(x.history) }))
      .sort((a, b) => b.score - a.score);
    if (ranked.length === 0) return [];
    const target = ranked.slice(0, Math.min(TOP_N, caps.max_open_positions));
    const targetSymbols = new Set(target.map((t) => t.symbol));

    const sells: SellInput[] = [...state.positions]
      .filter(([symbol]) => !targetSymbols.has(symbol))
      .map(([symbol, held]) => ({ side: 'sell' as const, symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));

    const wanted = target.map((t) => ({
      symbol: t.symbol,
      weightBps: t.score > 0 ? FULL_WEIGHT_BPS : DEFENSIVE_WEIGHT_BPS,
    }));
    if (sells.length > 0) {
      // Proceeds land at the next open; buy replacements on the next bar.
      pendingBuys = wanted;
      return sells.slice(0, caps.max_orders_per_bar) as OrderInput[];
    }
    if (tradedBar > LAST_BUY_BAR) return [];
    return buys(state, wanted);
  },
});
