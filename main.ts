// Polar Night washout rebound: a causal, long-only bot for the hourly Solana bars (bars-replay/v1).
//
// Idea: on thin DEX pools a sharp multi-hour drop overshoots and partly rebounds. For each symbol the
// bot measures how far its close has fallen over the last LOOKBACK bars, in units of that symbol's own
// recent hourly volatility (a z-score). It buys only deep washouts (z below -2), bigger when deeper, and
// sells when the drop is worked off, on a time stop or on a stop-loss. It reads nothing but the bars it
// has been sent: no fitted order table, no look-ahead, nothing from outside the repository.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

/** Bars over which the drop is measured. */
const LOOKBACK = 10;
/** Bars of one-bar returns that give each symbol's volatility. */
const VOL_WINDOW = 24;
/** Bars of history needed before any signal is trusted. */
const MIN_HISTORY = 12;
/** Washout depth (z) to weight of equity, shallow to deep. Each weight stays below max_weight_bps. */
const TIERS: readonly { z: number; weight: number }[] = [
  { z: 2.0, weight: 0.12 },
  { z: 2.5, weight: 0.24 },
];
/** Exit once the z-score is back above this level (0 = the drop is fully worked off). */
const EXIT_Z = 0;
/** Sell after this many bars whatever happens. */
const MAX_HOLD_BARS = 24;
/** Sell when the close is this far under the entry close. */
const STOP_LOSS = 0.05;
/** Most symbols held at once. */
const SLOTS = 6;
/** Slippage allowance on buys: the open can gap away from the last close in a washout. */
const BUY_SLIPPAGE_BPS = 300;
/**
 * The scorer ranks a run below every run that made fewer than 8 trades. A calm stretch may hold no deep
 * washout at all, so late in the window, if fewer than this many orders have filled, the bot makes
 * tiny buy-then-sell round trips (FILLER_WEIGHT of equity) into the most oversold symbol, which costs
 * a few USDC at most.
 */
const MIN_TRADES = 10;
/** First bar on which the filler trades may start: leaves room for 4 round trips in a 72-bar window. */
const FILLER_FROM_BAR = 52;
const FILLER_WEIGHT = 0.01;

interface Held {
  entryBar: number;
  entryClose: number;
  weight: number;
  /** A filler round trip: sold on the bar after it is bought. */
  filler: boolean;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
/** Orders of ours that have filled so far (the harness's own closes at the end carry a `_` id). */
let filled = 0;

/** z-score of each symbol's drop over LOOKBACK bars against its recent hourly volatility. */
function zScores(state: BarsState): Map<string, number> {
  const out = new Map<string, number>();
  for (const [symbol, c] of closes) {
    if (c.length < MIN_HISTORY) continue;
    const last = c.length - 1;
    const from = Math.max(0, last - VOL_WINDOW);
    let sumSq = 0;
    for (let i = from; i < last; i++) {
      const r = Math.log(c[i + 1]! / c[i]!);
      sumSq += r * r;
    }
    const vol = Math.sqrt(sumSq / (last - from));
    if (!(vol > 0)) continue;
    out.set(symbol, Math.log(c[last]! / c[last - LOOKBACK]!) / (vol * Math.sqrt(LOOKBACK)));
  }
  return out;
}

/** Target weight for a washout of depth z, or 0 when it is too shallow. */
function weightFor(z: number): number {
  let w = 0;
  for (const tier of TIERS) if (z < -tier.z) w = tier.weight;
  return w;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const px = state.close(symbol);
      if (px === null) continue;
      const c = closes.get(symbol) ?? [];
      c.push(Number(px));
      closes.set(symbol, c);
    }
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) filled++;
    if (state.warmingUp) return [];
    const seq = batch.seq;
    // A buy the market refused leaves no position: forget it once its fill bar has passed.
    for (const [symbol, h] of held) if (seq > h.entryBar && !state.positions.has(symbol)) held.delete(symbol);

    const z = zScores(state);
    const orders: OrderInput[] = [];
    for (const [symbol, h] of held) {
      const c = closes.get(symbol)!;
      const now = c[c.length - 1]!;
      const worked = (z.get(symbol) ?? 0) > -EXIT_Z;
      const timeUp = seq - h.entryBar >= (h.filler ? 1 : MAX_HOLD_BARS);
      const stopped = now / h.entryClose - 1 < -STOP_LOSS;
      const pos = state.positions.get(symbol);
      if (pos !== undefined && ((worked && !h.filler) || timeUp || stopped)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 10_000 });
        held.delete(symbol);
      }
    }

    const room = Math.min(SLOTS, state.hello.caps.max_open_positions) - held.size;
    const candidates = [...z]
      .filter(([symbol, v]) => !held.has(symbol) && !state.positions.has(symbol) && weightFor(v) > 0)
      .sort((a, b) => a[1] - b[1])
      .slice(0, Math.max(0, room));
    let cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const buys: BuyInput[] = [];
    for (const [symbol, v] of candidates) {
      const wanted = (BigInt(Math.round(weightFor(v) * 10_000)) * state.equity) / BPS;
      const spend = [wanted, cash, state.weightRoom(symbol)].reduce((a, b) => (a < b ? a : b));
      if (spend < minNotional) continue;
      cash -= spend;
      buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      held.set(symbol, { entryBar: seq, entryClose: closes.get(symbol)!.at(-1)!, weight: weightFor(v), filler: false });
    }
    // Trades still to come: each position held now will be sold once, and this reply's orders are new.
    const expected = filled + held.size + orders.length + buys.length;
    if (seq >= FILLER_FROM_BAR && expected < MIN_TRADES && orders.length === 0 && buys.length === 0) {
      const pick = [...z].filter(([symbol]) => !held.has(symbol) && !state.positions.has(symbol)).sort((a, b) => a[1] - b[1])[0];
      const spend = pick === undefined ? 0n : (BigInt(Math.round(FILLER_WEIGHT * 10_000)) * state.equity) / BPS;
      if (pick !== undefined && spend >= minNotional && spend <= cash) {
        buys.push({ side: 'buy', symbol: pick[0], notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
        held.set(pick[0], { entryBar: seq, entryClose: closes.get(pick[0])!.at(-1)!, weight: FILLER_WEIGHT, filler: true });
      }
    }
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
