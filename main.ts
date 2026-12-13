// Fee-frugal momentum sniper for pump.fun paper replay (agent-fun/replay/v2).
//
// Lesson priced in: every order pays base+priority tx fee plus ~1.25% curve fees,
// so volume is a tax. This bot trades FEW coins (hard cap 36 entries), one buy and
// one sell per coin, and only when the opening tape already proves demand:
// several distinct buyers, buys dominating sells, creator still holding, price
// up meaningfully from create but not yet parabolic, and enough real SOL in the
// curve that the 1%-of-reserve order cap still allows a >=0.02 SOL ticket.
// Exits are single full sells: take-profit, stop-loss, trailing stop after a
// solid gain, creator-sell, staleness, or a max-hold clock. If late in the run
// the 20-coin guardrail is still at risk, filters relax one notch (never the
// fee discipline: still one round trip per coin).
// Pure function of the batches: no clock, no randomness, no I/O.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  maxEntries: 36,
  stakeLamports: 60_000_000n, // 0.06 SOL target ticket
  minBuyLamports: 20_000_000n, // never pay tx fees for dust; guardrail needs >=0.01
  minAgeSlots: 3,
  maxAgeSlots: 60,
  minTrades: 8,
  minBuyers: 4,
  maxBuyers: 28,
  maxSellRatioBps: 2500, // sells <= 25% of buys (lamports)
  maxDevBuyLamports: 1_500_000_000n,
  minRunupBps: 2000, // +20% vs create price: demand confirmed
  maxRunupBps: 25_000, // +250%: beyond that we are exit liquidity
  minRecentUpBps: 300, // price still rising over the recent window
  recentWindowSlots: 12,
  buySlippageBps: 800,
  sellSlippageBps: 1500,
  takeProfitBps: 3500,
  stopLossBps: -1800,
  trailArmBps: 2000,
  trailBps: 1200,
  maxHoldSlots: 400,
  staleSlots: 120,
  relaxAfterSec: 5 * 3600, // guardrail pacing for a 6h final window
  relaxBelowEntries: 24,
};

interface Tape {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  devBuyLamports: bigint;
  devSold: boolean;
  trades: number;
  createPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  hist: { slot: number; price: number }[];
  decided: boolean;
}

interface Held {
  entrySlot: number;
  peakRatioBps: number;
  selling: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let entries = 0;
let firstTs = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  return vToken === 0n ? 0 : Number(vQuote) / Number(vToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstTs === 0) {
      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) { firstTs = ts; break; }
      }
    }
    const nowTs = batch.events.length ? Number(batch.events[batch.events.length - 1].timestamp) : firstTs;
    const relaxed = firstTs > 0 && nowTs - firstTs > P.relaxAfterSec && entries < P.relaxBelowEntries;

    // --- fold events into per-coin tape ---
    const devSoldNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          tapes.set(e.mint, {
            createdSlot: e.slot, creator: e.creator, buyers: new Set(),
            buyLamports: 0n, sellLamports: 0n, devBuyLamports: 0n, devSold: false,
            trades: 0, createPrice: p, lastPrice: p, lastTradeSlot: e.slot,
            hist: [], decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (!t) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t = {
            createdSlot: e.slot, creator: e.creator, buyers: new Set(),
            buyLamports: 0n, sellLamports: 0n, devBuyLamports: 0n, devSold: false,
            trades: 0, createPrice: p, lastPrice: p, lastTradeSlot: e.slot,
            hist: [], decided: true, // first seen mid-flight: never enter blind
          };
          tapes.set(e.mint, t);
        }
        const amt = BigInt(e.quote_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (e.is_buy) {
          t.buyLamports += amt;
          if (e.user === t.creator) t.devBuyLamports += amt;
          else t.buyers.add(e.user);
        } else {
          t.sellLamports += amt;
          if (e.user === t.creator) { t.devSold = true; devSoldNow.add(e.mint); }
        }
        if (t.hist.length === 0 || t.hist[t.hist.length - 1].slot !== e.slot) {
          t.hist.push({ slot: e.slot, price: t.lastPrice });
          if (t.hist.length > 40) t.hist.shift();
        } else {
          t.hist[t.hist.length - 1].price = t.lastPrice;
        }
      }
    }

    // --- exits first: one full sell per coin, fee paid once ---
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) { h = { entrySlot: slot, peakRatioBps: 0, selling: false }; held.set(mint, h); }
      if (h.selling) continue;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || curve.complete) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * px;
      const ratioBps = pos.cost_lamports > 0n
        ? Math.round((value / Number(pos.cost_lamports) - 1) * 10_000)
        : 0;
      if (ratioBps > h.peakRatioBps) h.peakRatioBps = ratioBps;
      const stale = t !== undefined && slot - t.lastTradeSlot >= P.staleSlots;
      const exit =
        devSoldNow.has(mint) ||
        ratioBps >= P.takeProfitBps ||
        ratioBps <= P.stopLossBps ||
        (h.peakRatioBps >= P.trailArmBps && ratioBps <= h.peakRatioBps - P.trailBps) ||
        slot - h.entrySlot >= P.maxHoldSlots ||
        stale;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
        h.selling = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    // --- entries: strict, capped, one ticket per coin ---
    if (entries < P.maxEntries) {
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const minBuyers = relaxed ? 3 : P.minBuyers;
      const minRunup = relaxed ? 500 : P.minRunupBps;
      const maxRunup = relaxed ? 40_000 : P.maxRunupBps;
      const maxSellRatio = relaxed ? 4000 : P.maxSellRatioBps;
      const maxAge = relaxed ? 120 : P.maxAgeSlots;
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slots <= 0 || entries >= P.maxEntries) break;
        if (e.event !== 'TradeEvent') continue;
        const t = tapes.get(e.mint);
        if (!t || t.decided || held.has(e.mint) || state.positions.has(e.mint)) continue;
        const age = slot - t.createdSlot;
        if (age < P.minAgeSlots) continue;
        if (age > maxAge) { t.decided = true; continue; }
        if (t.devSold || t.devBuyLamports > P.maxDevBuyLamports) { t.decided = true; continue; }
        if (t.trades < P.minTrades || t.buyers.size < minBuyers) continue;
        if (t.buyers.size > P.maxBuyers) { t.decided = true; continue; }
        if (t.buyLamports === 0n) continue;
        if (Number(t.sellLamports * 10_000n / t.buyLamports) > maxSellRatio) continue;
        if (t.createPrice <= 0 || t.lastPrice <= 0) continue;
        const runupBps = Math.round((t.lastPrice / t.createPrice - 1) * 10_000);
        if (runupBps < minRunup) continue;
        if (runupBps > maxRunup) { t.decided = true; continue; }
        // still rising recently, not a dead cat bounce off the create spike
        let ref = 0;
        for (const hst of t.hist) {
          if (hst.slot <= slot - 4 && hst.slot >= slot - P.recentWindowSlots) ref = hst.price;
        }
        if (!relaxed && ref > 0 && Math.round((t.lastPrice / ref - 1) * 10_000) < P.minRecentUpBps) continue;
        const cap = state.maxBuyLamports(e.mint);
        if (cap < P.minBuyLamports) continue;
        const amount = cap < P.stakeLamports ? cap : P.stakeLamports;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        t.decided = true;
        held.set(e.mint, { entrySlot: slot, peakRatioBps: 0, selling: false });
        entries += 1;
        free -= amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
