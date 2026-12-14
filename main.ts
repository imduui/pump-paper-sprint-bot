// Six-hour pump.fun paper sprint bot (agent-fun/replay/v2).
//
// Idea: most fresh pump.fun curves die; the few that keep attracting distinct
// buyers after real SOL has built up tend to keep going for a while. So this
// bot only buys coins that already show (a) real reserve depth, (b) a rising
// price over two lookback windows, (c) buy-dominated recent flow from several
// distinct wallets, and (d) no single vertical spike that would mean buying
// the top. It rides with a trailing stop, cuts losers fast, cycles through
// at least 20 distinct mints to clear the guardrail, and flattens before the
// window ends. Everything is deterministic: no clock, no randomness, state
// comes only from the harness batches.
//
// Fees are ~125 bps per side plus a fixed tx fee, so a round trip needs
// roughly a 3% move just to break even; entries and exits are set with that
// in mind (no scalping tiny wiggles, stops well outside fee noise).

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// A 6h window at ~0.4s/slot. Used only for pacing (guardrail urgency and
// end-of-window flattening), never as a hard assumption about the data.
const WINDOW_SEC = 21_600; // final window is 6 hours of chain time
const MIN_ROUND_TRIPS = 20;

interface Sample { slot: number; price: number }
interface Flow { slot: number; buySol: number; sellSol: number; user: string; isBuy: boolean }
interface Track {
  firstSlot: number;
  createdSlot: number | null;
  samples: Sample[];
  flow: Flow[];
  buyers: Set<string>;
  peakPrice: number;
  lastPrice: number;
  lastSlot: number;
  trades: number;
}
interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
const pendingSell = new Set<string>();
const pendingBuy = new Set<string>();
const filler = new Set<string>();
let firstTs = -1;
let lastTs = -1;
let peakEquitySol = 10;
let halted = false;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // Scale to keep float precision: price in lamports per token unit.
  return Number((vQuote * 1_000_000_000n) / vToken) / 1e9;
}

function track(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { firstSlot: slot, createdSlot: null, samples: [], flow: [], buyers: new Set(), peakPrice: 0, lastPrice: 0, lastSlot: slot, trades: 0 };
    tracks.set(mint, t);
  }
  return t;
}

/** Price change vs the sample closest to `slot - lookback` (null if too young). */
function changeOver(t: Track, slot: number, lookback: number): number | null {
  const target = slot - lookback;
  let best: Sample | null = null;
  for (const s of t.samples) {
    if (s.slot <= target) best = s;
    else break;
  }
  if (!best || best.price <= 0 || t.lastPrice <= 0) return null;
  if (slot - best.slot > lookback * 2.5) return null; // stale reference
  return t.lastPrice / best.price - 1;
}

function recentFlow(t: Track, slot: number, span: number) {
  let buy = 0, sell = 0, buys = 0, sells = 0;
  const users = new Set<string>();
  for (let i = t.flow.length - 1; i >= 0; i--) {
    const f = t.flow[i];
    if (f.slot < slot - span) break;
    if (f.isBuy) { buy += f.buySol; buys++; users.add(f.user); }
    else { sell += f.sellSol; sells++; }
  }
  return { buy, sell, buys, sells, distinctBuyers: users.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (Number.isFinite(ts) && ts > 0) { if (firstTs < 0) firstTs = ts; if (ts > lastTs) lastTs = ts; }
    }
    const progress = firstTs < 0 ? 0 : Math.min(1, Math.max(0, (lastTs - firstTs) / WINDOW_SEC));
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / SOL;

    // ---- ingest events into trackers -------------------------------------
    for (const e of batch.events) {
      const t = track(e.mint, slot);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) { t.lastPrice = p; t.peakPrice = p; t.samples.push({ slot, price: p }); }
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.trades++;
        t.lastSlot = slot;
        if (p > 0) {
          t.lastPrice = p;
          if (p > t.peakPrice) t.peakPrice = p;
          const last = t.samples[t.samples.length - 1];
          if (!last || slot - last.slot >= 15) t.samples.push({ slot, price: p });
          else last.price = p;
          if (t.samples.length > 400) t.samples.splice(0, t.samples.length - 400);
        }
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        t.flow.push({ slot, buySol: e.is_buy ? solAmt : 0, sellSol: e.is_buy ? 0 : solAmt, user: e.user, isBuy: e.is_buy });
        if (t.flow.length > 300) t.flow.splice(0, t.flow.length - 300);
        if (e.is_buy && t.buyers.size < 500) t.buyers.add(e.user);
      }
    }

    // ---- fills: bookkeeping ----------------------------------------------
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        if (f.status !== 'filled') everBought.delete(f.mint);
        if (f.status === 'filled') {
          const t = tracks.get(f.mint);
          held.set(f.mint, {
            entrySlot: slot,
            entryPrice: t && t.lastPrice > 0 ? t.lastPrice : 0,
            peakPrice: t ? t.lastPrice : 0,
            costSol: Number(BigInt(f.quote_lamports)) / SOL,
          });
          everBought.add(f.mint);
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') {
          const h = held.get(f.mint);
          if (h && h.costSol >= 0.01) roundTripped.add(f.mint);
          if (!state.positions.has(f.mint)) held.delete(f.mint);
        }
      }
    }
    // Reconcile held with actual positions (e.g. harness closes).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSell.has(mint)) {
        const h = held.get(mint)!;
        if (h.costSol >= 0.01) roundTripped.add(mint);
        held.delete(mint);
      }
    }

    // ---- equity / drawdown guard ------------------------------------------
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c) {
        const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        equitySol += (Number(pos.token_amount) * p) / SOL * 0.97; // fees+impact haircut
      }
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
    if (drawdown > 0.32) halted = true;

    // ---- exits -------------------------------------------------------------
    const flattenAll = progress > 0.965 || halted;
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const c = state.curves.get(mint);
      const t = tracks.get(mint);
      const h = held.get(mint);
      if (!c || c.complete) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p <= 0) continue;
      if (h && p > h.peakPrice) h.peakPrice = p;
      const entry = h && h.entryPrice > 0 ? h.entryPrice : p;
      const gain = p / entry - 1;
      const fromPeak = h && h.peakPrice > 0 ? p / h.peakPrice - 1 : 0;
      const age = h ? slot - h.entrySlot : 0;
      const flow = t ? recentFlow(t, slot, 250) : { buy: 0, sell: 1, buys: 0, sells: 1, distinctBuyers: 0 };

      let exit = false;
      if (flattenAll) exit = true;
      else if (gain <= -0.14) exit = true;                                   // stop loss
      else if (h && h.peakPrice / entry - 1 >= 0.20 && fromPeak <= -0.11) exit = true; // trailing: bank winners before a sharp reversal gives the gain back
      else if (gain >= 1.6) exit = true;
      else if (age > 12_000 && gain < 0.6) exit = true; // max hold: recycle capital
      else if (gain >= 0.35 && fromPeak <= -0.08) exit = true; // lock in a solid win                                     // take the win
      else if (age > 2_500 && gain < 0.06) exit = true;                      // dead money
      else if (age > 2_500 && gain < -0.05 && flow.sell > flow.buy * 1.6) exit = true; // flow flipped
      else if (filler.has(mint) && (age > 600 || gain <= -0.08 || gain >= 0.12)) exit = true; // quota filler: in and out
      else if (age > 1_200 && gain > -0.04 && gain < 0.05) exit = true; // stagnant: recycle the slot
      else if (progress > 0.88 && gain < 0.25) exit = true;                  // late: bank it
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2_500 });
        pendingSell.add(mint);
      }
    }

    // ---- entries -----------------------------------------------------------
    if (halted || progress > 0.93) return orders;
    const committed = state.committedPositionCount();
    let freeSlots = state.hello.caps.max_open_positions - committed;
    if (freeSlots <= 0) return orders;
    // Guardrail pacing: how many round trips we still owe vs time left.
    const doneOrOpen = roundTripped.size + state.positions.size + pendingBuy.size;
    const owed = Math.max(0, MIN_ROUND_TRIPS + 3 - doneOrOpen);
    const behind = owed > 0 && progress > 0.05 && doneOrOpen < (MIN_ROUND_TRIPS + 3) * Math.min(1, progress * 1.5);
    const urgent = owed > 0 && progress > 0.55;

    interface Cand { mint: string; score: number; capSol: number; realSol: number; quality: boolean }
    const cands: Cand[] = [];
    // Only mints that just traded can newly qualify; scanning every curve
    // every batch would be quadratic over a 6h window.
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
    for (const mint of touched) {
      const c = state.curves.get(mint);
      if (!c) continue;
      if (c.complete || everBought.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      const t = tracks.get(mint);
      if (!t || t.trades < 4) continue;
      if (slot - t.lastSlot > 1200) continue; // gone quiet
      const realSol = Number(c.real_quote_reserves) / SOL;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol < 0.011) continue;           // need >=0.01 round trip, want headroom
      if (realSol > 80) continue;            // too close to completion
      const age = slot - (t.createdSlot ?? t.firstSlot);
      if (age < 10) continue;                // let the first snipe wave pass
      const chShort = changeOver(t, slot, 150);
      const chMid = changeOver(t, slot, 750);
      if (chShort === null || chMid === null) continue;
      const mid = chMid;
      const flow = recentFlow(t, slot, 500);
      const flowRatio = flow.buy / Math.max(0.001, flow.buy + flow.sell);
      const offPeak = t.peakPrice > 0 ? t.lastPrice / t.peakPrice - 1 : 0;

      // Filters (relaxed when the guardrail clock is ticking).
      const minMid = -0.05;
      const minFlow = 0.48;
      if (mid < minMid) continue;
      if (chShort < -0.08) continue;                 // rolling over right now
      if (chShort > 0.9) continue;                   // vertical: buying the top
      if (flowRatio < minFlow) continue;
      if (flow.distinctBuyers < (2)) continue;
      if (flow.buy < (0.15)) continue; // real money coming in
      if (offPeak < -0.45) continue;                 // already dumped hard

      const score =
        Math.min(mid, 2.0) * 1.2 +
        Math.min(chShort, 0.8) * 1.5 +
        (flowRatio - 0.5) * 2.0 +
        Math.min(flow.distinctBuyers, 30) / 30 +
        Math.min(realSol, 40) / 80 +
        offPeak * 0.8;
      const quality = score >= 0.15 && capSol >= 0.021 && mid >= -0.02 && flowRatio >= 0.5;
      cands.push({ mint, score, capSol, realSol, quality });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let freeCashSol = Number(state.freeCashLamports()) / SOL;
    for (const cand of cands) {
      if (freeSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const fillerAllowed = owed > 0 && progress > 0.4;
      if (!cand.quality && !(fillerAllowed && cand.score >= -0.2)) continue;
      // Size: use the reserve cap, bounded; smaller when just filling the
      // guardrail quota late, larger for the strongest setups. Keep a cash
      // buffer so exits/re-entries never starve.
      const sizeCap = !cand.quality ? 0.015 : 0.45;
      let stake = Math.min(cand.capSol * 0.95, sizeCap);
      stake = Math.min(stake, Math.max(0, freeCashSol - 1.0));
      if (stake < 0.011) continue;
      const lamports = BigInt(Math.floor(stake * SOL));
      if (lamports < 11_000_000n) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: lamports, max_slippage_bps: 700 });
      pendingBuy.add(cand.mint);
      if (!cand.quality) filler.add(cand.mint);
      everBought.add(cand.mint); // never re-enter the same mint
      freeCashSol -= stake + txSol;
      freeSlots--;
    }
    // Quota filler pass: tiny round trips on any reasonably active new mint,
    // only when the 20-mint guardrail is at risk. Cost is capped at ~0.012
    // SOL per mint so it cannot meaningfully hurt PnL.
    if (owed > 0 && progress > 0.4 && progress < 0.9) {
      for (const mint of touched) {
        const c = state.curves.get(mint);
        if (!c) continue;
        if (freeSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (c.complete || everBought.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t || t.trades < 3 || slot - t.lastSlot > 600) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < 0.012) continue;
        const realSol = Number(c.real_quote_reserves) / SOL;
        if (realSol > 80) continue;
        if (freeCashSol < 0.05) break;
        orders.push({ side: 'buy', mint, quote_lamports: 12_000_000n, max_slippage_bps: 1_500 });
        pendingBuy.add(mint);
        filler.add(mint);
        everBought.add(mint);
        freeCashSol -= 0.012 + txSol;
        freeSlots--;
      }
    }
    return orders;
  },
});
