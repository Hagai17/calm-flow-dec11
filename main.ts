// Calm-flow scalper for the pump.fun 6h paper sprint.
//
// Design (from dev-window analysis, deliberately not tuned to its best coins):
// most fresh pump.fun coins bleed after their first burst, and chasing a
// parabolic 90-second move loses to fees plus the dump that follows. The edge
// that survived every 6-hour slice of the dev day was boring: coins a few
// minutes old, with a real reserve already built, where buy flow over the
// last two minutes is steady (not explosive) and price drift is mildly
// positive. Those are bought small, sold into a modest take-profit, cut on a
// tight stop, and never held long enough to ride the long decay.
//
// Two sleeves:
//  - main:   age 2-60 min, real reserve 2.5-25 SOL, steady buy flow,
//            target 0.06 SOL, pyramiding only into winners.
//  - filler: tiny 0.015 SOL positions in younger coins, opened only while
//            the round-trip pace is behind what the 20-coin guardrail needs
//            over a 6-hour window, so the bar is met without churning.
//
// Risk controls: at most 5 open positions (harness cap), per-order size under
// the 1%-of-reserve cap, a cash floor that is never spent, stop-loss,
// trailing stop, stale-flow exit, hard max hold, and a drawdown brake that
// halves size after a 3% equity dip and stops new main entries after 6%.
// Everything is deterministic: no clock, no randomness, no network.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE = 0.0125; // protocol+creator fallback, per side

const P = {
  // main sleeve entry
  minAge: 120, maxAge: 3600,
  minReal: 2.5, maxReal: 25,
  win: 120, minTrades: 6, minBuyVol: 0.8, buyShare: 0.65, minBuyers: 4,
  minMom: 0.0, maxMom: 0.2, maxVsFirst: 6.0, recentSellMax: 0.5,
  target: 0.06, maxAdds: 2, addMinRet: 0.1, addWindow: 600,
  // filler sleeve entry
  filler: { minAge: 0, maxAge: 600, minReal: 1.0, maxReal: 20, target: 0.015, maxConcurrent: 2 },
  // exits (both sleeves)
  sl: 0.12, tp: 0.25, trailArm: 0.15, trail: 0.12,
  maxHold: 450, stale: 120,
  minOrder: 0.012,
};

interface Trade { t: number; buy: boolean; sol: number; price: number; user: string }
interface MintInfo {
  created: number; // block_time of CreateEvent, or first sighting minus a day
  trades: Trade[];
  firstPrice: number | null;
  entries: number;
}
interface PosMeta {
  entryT: number; peak: number; adds: number; sleeve: 'main' | 'filler'; held: boolean;
}

const mints = new Map<string, MintInfo>();
const posMeta = new Map<string, PosMeta>();
let startT: number | null = null;
let trips = 0;
let equityPeak = 10;
let brake = 1; // size multiplier from the drawdown brake

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const touched: string[] = [];
  let now = startT ?? 0;

  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status === 'filled' && !f.client_id.startsWith('_')) {
      // a full exit is counted when the position disappears below
    }
  }

  for (const e of batch.events) {
    const bt = e.block_time ?? now;
    if (bt > now) now = bt;
    if (startT === null && e.block_time) startT = e.block_time;
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        mints.set(e.mint, { created: bt, trades: [], firstPrice: null, entries: 0 });
      }
    } else if (e.event === 'TradeEvent') {
      let m = mints.get(e.mint);
      if (!m) {
        // coin born before the window: age unknown, treat as old
        m = { created: bt - 86_400, trades: [], firstPrice: null, entries: 0 };
        mints.set(e.mint, m);
      }
      const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (m.firstPrice === null) m.firstPrice = price;
      m.trades.push({ t: bt, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, price, user: e.user });
      while (m.trades.length && m.trades[0].t < bt - 900) m.trades.shift();
      touched.push(e.mint);
    }
  }
  if (startT === null) return orders;

  // position meta lifecycle: drop meta for closed positions, count trips
  for (const [mint, meta] of [...posMeta.entries()]) {
    if (state.positions.has(mint)) meta.held = true;
    else if (meta.held) {
      posMeta.delete(mint);
      trips += 1;
    } else if (![...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy')) {
      posMeta.delete(mint); // buy failed/rejected: no trip, free the slot
    }
  }

  // drawdown brake on marked equity
  let equity = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    equity += (Number(h.token_amount) * priceOf(state, mint) * (1 - FEE)) / SOL;
  }
  if (equity > equityPeak) equityPeak = equity;
  const dd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  brake = dd > 0.06 ? 0 : dd > 0.03 ? 0.5 : 1;

  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits ----
  for (const [mint, h] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const meta = posMeta.get(mint);
    const price = priceOf(state, mint);
    if (!meta || price <= 0 || h.token_amount === 0n) continue;
    const entryPx = Number(h.cost_lamports) / Number(h.token_amount);
    const ret = entryPx > 0 ? (price * (1 - FEE)) / entryPx - 1 : 0;
    if (price > meta.peak) meta.peak = price;
    const peakRet = entryPx > 0 ? (meta.peak * (1 - FEE)) / entryPx - 1 : 0;
    const age = now - meta.entryT;
    const info = mints.get(mint);
    const lastTrade = info && info.trades.length ? info.trades[info.trades.length - 1].t : now;
    let sell = false;
    if (ret <= -P.sl) sell = true;
    else if (peakRet >= P.trailArm && price <= meta.peak * (1 - P.trail)) sell = true;
    else if (ret >= P.tp) sell = true;
    else if (age >= P.maxHold) sell = true;
    else if (age >= 120 && now - lastTrade >= P.stale) sell = true;
    else if (age >= 60 && ret < 0 && info) {
      // flow reversal: sellers took over the last 30s while we are underwater;
      // leaving now beats waiting for the stop on a coin whose bid is gone
      let sv = 0, bv = 0;
      for (const t of info.trades) {
        if (t.t < now - 30) continue;
        if (t.buy) bv += t.sol; else sv += t.sol;
      }
      if (sv > 0.4 && sv > 0.65 * (bv + sv)) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 3000 });
      pendingMints.add(mint);
    }
  }

  // ---- entries ----
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  const elapsed = now - startT;
  const allowedTrips = 6 + 20 * Math.min(elapsed / 18_000, 1);
  const fillerCount = [...posMeta.values()].filter((x) => x.sleeve === 'filler').length;
  const cands: { score: number; mint: string; sleeve: 'main' | 'filler' }[] = [];
  const seen = new Set<string>();

  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const info = mints.get(mint);
    const curve = state.curves.get(mint);
    if (!info || !curve || curve.complete || pendingMints.has(mint)) continue;
    const isAdd = state.positions.has(mint);
    const meta = posMeta.get(mint);
    if (isAdd) {
      if (!meta || meta.sleeve !== 'main') continue;
      if (meta.adds >= P.maxAdds || now - meta.entryT > P.addWindow) continue;
      const h = state.positions.get(mint)!;
      if (Number(h.cost_lamports) / SOL >= P.target) continue;
      const entryPx = Number(h.cost_lamports) / Number(h.token_amount);
      const ret = entryPx > 0 ? (priceOf(state, mint) * (1 - FEE)) / entryPx - 1 : 0;
      if (ret < P.addMinRet) continue; // pyramid winners only
    } else {
      if (info.entries >= 1 || slotsFree <= 0) continue;
    }
    const age = now - info.created;
    const real = Number(curve.real_quote_reserves) / SOL;
    let sleeve: 'main' | 'filler' = 'main';
    if (!(age >= P.minAge && age <= P.maxAge && real >= P.minReal && real <= P.maxReal)) {
      const F = P.filler;
      if (isAdd) continue;
      if (!(age >= F.minAge && age <= F.maxAge && real >= F.minReal && real <= F.maxReal)) continue;
      if (fillerCount >= F.maxConcurrent) continue;
      if (trips + state.positions.size >= allowedTrips) continue;
      sleeve = 'filler';
    }
    if (sleeve === 'main' && brake === 0 && !isAdd) continue;

    const w = info.trades.filter((t) => t.t >= now - P.win);
    if (w.length < P.minTrades) continue;
    let buyVol = 0, sellVol = 0;
    const buyers = new Set<string>();
    for (const t of w) {
      if (t.buy) { buyVol += t.sol; buyers.add(t.user); } else sellVol += t.sol;
    }
    if (buyVol < P.minBuyVol) continue;
    if (buyVol < P.buyShare * (buyVol + sellVol + 1e-9)) continue;
    if (buyers.size < P.minBuyers) continue;
    const mom = w[0].price > 0 ? w[w.length - 1].price / w[0].price - 1 : 0;
    if (mom < P.minMom || mom > P.maxMom) continue;
    if (info.firstPrice && w[w.length - 1].price / info.firstPrice > P.maxVsFirst) continue;
    let sv2 = 0, bv2 = 0;
    for (const t of info.trades) {
      if (t.t < now - 20) continue;
      if (t.buy) bv2 += t.sol; else sv2 += t.sol;
    }
    if (sv2 > 0.3 && sv2 > P.recentSellMax * (bv2 + sv2 + 1e-9)) continue;
    if (!w[w.length - 1].buy) continue; // enter on a buy print, not into a sell

    cands.push({ score: buyVol * (1 + mom) + (sleeve === 'main' ? 1000 : 0), mint, sleeve });
  }

  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;
  for (const c of cands) {
    if (orders.length >= state.hello.caps.max_orders_per_batch - 1) break;
    const isAdd = state.positions.has(c.mint);
    const cap = (Number(state.maxBuyLamports(c.mint)) / SOL) * 0.98;
    const already = isAdd ? Number(state.positions.get(c.mint)!.cost_lamports) / SOL : 0;
    const target = (c.sleeve === 'filler' ? P.filler.target : P.target * (isAdd ? 1 : brake)) ;
    let want = Math.min(target - already, cap);
    if (!isAdd) {
      if (slotsFree <= 0 || want < P.minOrder) continue;
    } else if (want < 0.008) continue;
    if (want + tx > free - 0.05) {
      want = free - 0.05 - tx;
      if (want < P.minOrder) continue;
    }
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: BigInt(Math.floor(want * SOL)),
      max_slippage_bps: 1000,
    });
    free -= want + tx;
    if (!isAdd) {
      slotsFree -= 1;
      const info = mints.get(c.mint)!;
      info.entries += 1;
      posMeta.set(c.mint, { entryT: now, peak: priceOf(state, c.mint), adds: 0, sleeve: c.sleeve, held: false });
    } else {
      const meta = posMeta.get(c.mint);
      if (meta) meta.adds += 1;
    }
  }
  return orders;
}

await runBot({ onBatch });
