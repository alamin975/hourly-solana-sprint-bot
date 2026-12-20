// Hourly Solana dip-reversion bot for agent-fun/bars-replay/v1.
//
// Idea: on hourly bars these Solana DEX symbols mean-revert around a slow
// trend over roughly a day. Each bar we measure how far a symbol's close sits
// below its 24-bar EMA, standardised by its own recent hourly volatility
// (a dip z-score), blended with the same measure on an 8-bar EMA so a fresh
// washout counts for more than a stale one. The deepest dips are bought at
// the per-symbol weight cap, up to four at once, and sold when the dip has
// mostly reverted, after a day, on an 8% gain, or on a 5% loss. Cash is the
// default: in a falling window this stays mostly out and only buys
// oversold bounces, which is how it aims to beat buy-and-hold.
//
// Deterministic: no clock, no environment, no randomness. Orders decided on
// a bar fill at the next bar's open, so every decision uses closes only.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLOW_SPAN = 24; // EMA span for the main dip measure (one day of hours)
const FAST_SPAN = 8; // EMA span for the fresher dip measure
const FAST_WEIGHT = 0.2; // blend weight of the fast dip in the entry score
const ENTRY_Z = 1.15; // blended dip z-score needed to buy
const EXIT_Z = -0.5; // sell once the slow dip z-score falls back to this
const MAX_HOLD_BARS = 24; // time stop: one day
const TAKE_PROFIT = 0.08; // sell at +8% over cost
const STOP_LOSS = -0.05; // sell at -5% under cost
const MAX_POSITIONS = 4; // concurrent positions (weight cap does the rest)
const COOLDOWN_BARS = 6; // bars before re-buying a symbol we just traded
const MAX_SLIPPAGE_BPS = 2500; // wide: the fill is the next open either way
const LATE_BAR = 90; // if still short of trades by here, lower the bar
const LATE_ENTRY_Z = 0.6;

interface SymbolState {
  closes: number[];
  slowEma: number;
  fastEma: number;
  entrySeq: number; // seq of the bar our buy was decided on (-1 = flat)
  lastTradeSeq: number;
}

const symbols = new Map<string, SymbolState>();
let fillsSeen = 0;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], slowEma: 0, fastEma: 0, entrySeq: -1, lastTradeSeq: -1000 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Hourly log-return volatility over the last day, floored to stay sane. */
function volatility(closes: number[]): number {
  const from = Math.max(1, closes.length - 24);
  const rets: number[] = [];
  for (let i = from; i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

/** Dip z-score: how far below the EMA the close is, in volatility units. */
function dipZ(close: number, ema: number, vol: number, span: number): number {
  return -Math.log(close / ema) / (vol * Math.sqrt(span / 2));
}

await runBars({
  onBatch(state, batch) {
    // Fold this bar's closes into the per-symbol history and EMAs.
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const s = stateFor(bar.symbol);
      if (s.closes.length === 0) {
        s.slowEma = close;
        s.fastEma = close;
      } else {
        s.slowEma += (2 / (SLOW_SPAN + 1)) * (close - s.slowEma);
        s.fastEma += (2 / (FAST_SPAN + 1)) * (close - s.fastEma);
      }
      s.closes.push(close);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first: reversion done, time stop, take-profit, or stop-loss.
    for (const [symbol, held] of state.positions) {
      const s = stateFor(symbol);
      const close = s.closes[s.closes.length - 1];
      if (close === undefined) continue;
      const value = state.value(symbol, held.qty);
      const ret = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const age = s.entrySeq >= 0 ? batch.seq - s.entrySeq : MAX_HOLD_BARS;
      const z = dipZ(close, s.slowEma, volatility(s.closes), SLOW_SPAN);
      if (z <= EXIT_Z || age >= MAX_HOLD_BARS || ret >= TAKE_PROFIT || ret <= STOP_LOSS) {
        const sell: SellInput = {
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        orders.push(sell);
        selling.add(symbol);
        s.entrySeq = -1;
        s.lastTradeSeq = batch.seq;
      }
    }

    // Entries: rank every flat symbol by blended dip score, buy the deepest.
    const entryZ = batch.seq >= LATE_BAR && fillsSeen < 8 ? LATE_ENTRY_Z : ENTRY_Z;
    const candidates: { symbol: string; score: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      const s = stateFor(symbol);
      if (s.closes.length < SLOW_SPAN) continue;
      if (batch.seq - s.lastTradeSeq < COOLDOWN_BARS) continue;
      const close = s.closes[s.closes.length - 1]!;
      const vol = volatility(s.closes);
      const slow = dipZ(close, s.slowEma, vol, SLOW_SPAN);
      const fast = dipZ(close, s.fastEma, vol, FAST_SPAN);
      const score = (1 - FAST_WEIGHT) * slow + FAST_WEIGHT * fast;
      if (score >= entryZ) candidates.push({ symbol, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const room = Math.min(
      MAX_POSITIONS - state.positions.size + selling.size,
      state.hello.caps.max_orders_per_bar - orders.length,
    );
    let spendable = state.cash;
    for (const { symbol } of candidates.slice(0, Math.max(0, room))) {
      const byWeight = state.weightRoom(symbol);
      const byCash = (spendable * 98n) / 100n;
      const notional = byWeight < byCash ? byWeight : byCash;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const buy: BuyInput = {
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(buy);
      spendable -= notional;
      const s = stateFor(symbol);
      s.entrySeq = batch.seq;
      s.lastTradeSeq = batch.seq;
    }

    return orders;
  },
});
