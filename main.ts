// Revision: risk limits and order caps re-checked before submission.
// Polar Night SOL Hourly Sprint — an original cross-sectional momentum strategy
// for the make.fun hourly Solana bars harness (vendor/makefun-bars.ts).
//
// Idea, in one paragraph: every bar, rank the whole universe by risk-adjusted
// momentum — trailing return over the lookback window divided by the realised
// volatility of hourly returns — and hold only the strongest names that also
// clear an absolute trend filter (price above its own slow average, momentum
// positive, volatility inside a sane band: neither dead nor exploding). Held
// positions leave on a trailing stop from their peak close since entry, on a
// hard stop versus cost, on momentum rolling over, or when they fall out of
// the top ranks while a clearly stronger candidate wants the slot. Sells are
// always sent before buys, stakes are equity split across the available slots
// (capped by max weight and by unspent cash), every order caps slippage at
// 100 bps, and nothing trades during warmup — the warmup bars only seed the
// per-symbol price history the indicators need.
//
// Determinism: plain float64 arithmetic on closes, fixed iteration over the
// hello symbol order, ties broken by that same order. Same bars, same orders.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 48;          // bars of history for momentum / volatility (2 days of 1h bars)
const TREND_BARS = 96;        // slow average the price must sit above to enter
const MIN_HISTORY = 50;       // bars a symbol needs before it can be ranked
const MAX_SLIPPAGE_BPS = 100; // 1% past the decision close, on every order
const TRAIL_STOP = 0.12;      // exit if close falls 12% below the peak close since entry
const HARD_STOP = 0.88;       // exit if position value falls to 88% of cost
const TAKE_PROFIT = 1.6;      // bank a position worth 60% over cost
const MIN_MOMENTUM = 0.02;    // entries need >2% trailing return, not just "least bad"
const MIN_VOL = 0.0015;       // hourly-return stdev floor: skip flat/dead series
const MAX_VOL = 0.09;         // hourly-return stdev ceiling: skip blow-off chaos
const ROTATE_EDGE = 1.8;      // a challenger must score 1.8x a held name to force rotation

interface Series {
  closes: number[];      // rolling closes, capped at TREND_BARS + a little
  peak: number;          // highest close seen while held (trailing-stop anchor)
  fresh: boolean;        // had a bar in the current batch
}

const series = new Map<string, Series>();

function track(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0, fresh: false };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  if (close > 0 && bar.v !== '0') {
    s.closes.push(close);
    if (s.closes.length > TREND_BARS + 8) s.closes.splice(0, s.closes.length - (TREND_BARS + 8));
  }
  s.fresh = true;
  return s;
}

/** Risk-adjusted momentum score, or null when the symbol is not rankable. */
function score(s: Series): { score: number; momentum: number; vol: number; last: number } | null {
  const c = s.closes;
  if (c.length < MIN_HISTORY) return null;
  const last = c[c.length - 1];
  const base = c[c.length - 1 - Math.min(LOOKBACK, c.length - 1)];
  if (!(base > 0)) return null;
  const momentum = last / base - 1;
  // Realised volatility of hourly log-ish returns over the lookback window.
  const start = Math.max(1, c.length - LOOKBACK);
  let mean = 0;
  const rets: number[] = [];
  for (let i = start; i < c.length; i++) {
    const r = c[i] / c[i - 1] - 1;
    rets.push(r);
    mean += r;
  }
  if (rets.length < 12) return null;
  mean /= rets.length;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  const vol = Math.sqrt(variance / rets.length);
  if (!(vol > 0)) return null;
  return { score: momentum / (vol * Math.sqrt(rets.length)), momentum, vol, last };
}

/** Slow-average trend filter: last close above the mean of the trend window. */
function aboveTrend(s: Series): boolean {
  const c = s.closes;
  const n = Math.min(TREND_BARS, c.length);
  if (n < MIN_HISTORY) return false;
  let sum = 0;
  for (let i = c.length - n; i < c.length; i++) sum += c[i];
  return c[c.length - 1] > sum / n;
}

await runBars({
  onBatch(state, batch) {
    for (const s of series.values()) s.fresh = false;
    for (const bar of batch.bars) track(bar);
    // Warmup bars only seed history; the replay would reject orders anyway.
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const slots = Math.max(1, Math.min(state.hello.symbols.length, caps.max_open_positions));

    // Rank every fresh, rankable symbol; hello order breaks ties.
    const ranked = state.hello.symbols
      .map(({ symbol }, i) => {
        const s = series.get(symbol);
        const sc = s && s.fresh ? score(s) : null;
        return sc ? { symbol, i, s: s!, ...sc } : null;
      })
      .filter((x) => x !== null)
      .sort((a, b) => b.score - a.score || a.i - b.i);
    const bySymbol = new Map(ranked.map((r) => [r.symbol, r]));
    const topSet = new Set(ranked.slice(0, slots).map((r) => r.symbol));

    // ---- exits first ------------------------------------------------------
    const sells: SellInput[] = [];
    const selling = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = series.get(symbol);
      if (!s || !s.fresh || s.closes.length === 0) continue;
      const last = s.closes[s.closes.length - 1];
      if (last > s.peak) s.peak = last;
      const value = state.value(symbol, held.qty);
      const r = bySymbol.get(symbol);
      const trailing = s.peak > 0 && last <= s.peak * (1 - TRAIL_STOP);
      const hardStop = value * 100n <= held.cost * BigInt(Math.round(HARD_STOP * 100));
      const takeProfit = value * 10n >= held.cost * BigInt(Math.round(TAKE_PROFIT * 10));
      const rolledOver = r !== undefined && r.momentum < 0 && !aboveTrend(s);
      // Rotation: out of the top ranks and the best unheld challenger is far stronger.
      const challenger = ranked.find((x) => !state.positions.has(x.symbol));
      const rotate =
        !topSet.has(symbol) &&
        r !== undefined &&
        challenger !== undefined &&
        challenger.score > Math.max(r.score, 0) * ROTATE_EDGE &&
        challenger.momentum > MIN_MOMENTUM;
      if (trailing || hardStop || takeProfit || rolledOver || rotate) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        s.peak = 0; // re-anchor on any future re-entry
      }
    }

    // ---- entries ----------------------------------------------------------
    // Stake: equity across slots, capped by max weight and unspent cash.
    // Positions sold in this reply do not free a slot or cash until they fill
    // at the next open, so room counts only currently-unheld capacity.
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const cand of ranked) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(cand.symbol) || selling.has(cand.symbol)) continue;
      if (!topSet.has(cand.symbol)) break; // only the strongest names, in rank order
      if (cand.momentum <= MIN_MOMENTUM) continue;
      if (cand.vol < MIN_VOL || cand.vol > MAX_VOL) continue;
      if (!aboveTrend(cand.s)) continue;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cand.s.peak = cand.last; // trailing stop anchors at the entry close
      cash -= slice;
      room--;
    }
    return orders;
  },
});
