// Two-tier fee-frugal momentum bot for pump.fun paper replay (agent-fun/replay/v2).
//
// Fees tax every order (tx fee + ~1.25% curve fee each side), so this bot
// trades few coins, one buy and one full sell per coin, and sizes by signal:
//  - Tier A (the money): coins that already survived their opening minutes —
//    age 80-1200 slots, 12+ distinct buyers, price +80%..+700% from create,
//    sells still a minority, creator still holding. Ticket up to 0.35 SOL
//    (still capped by the harness at 1% of real reserve). Wide exits let a
//    winner run: TP +60%, SL -25%, trailing stop, max hold 1500 slots.
//  - Tier B (guardrail filler): younger momentum coins at the minimum
//    sensible ticket (0.02 SOL) with tight exits, paced across the run so
//    the 20-coin round-trip guardrail is met without paying volume fees.
//    Late in the run, if entries still trail the guardrail, B filters relax
//    one notch — never the one-round-trip discipline.
// Pure function of the batches: no clock, no randomness, no I/O.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

interface Tier {
  minAge: number; maxAge: number; minTrades: number; minBuyers: number;
  maxSellRatioBps: number; minRunupBps: number; maxRunupBps: number;
  stakeLamports: bigint; minBuyLamports: bigint;
  takeProfitBps: number; stopLossBps: number;
  trailArmBps: number; trailBps: number; maxHoldSlots: number;
}

const A: Tier = {
  minAge: 150, maxAge: 1200, minTrades: 25, minBuyers: 12,
  maxSellRatioBps: 3000, minRunupBps: 8000, maxRunupBps: 70_000,
  stakeLamports: 350_000_000n, minBuyLamports: 50_000_000n,
  takeProfitBps: 6000, stopLossBps: -2500,
  trailArmBps: 3000, trailBps: 2500, maxHoldSlots: 1500,
};
const B: Tier = {
  minAge: 30, maxAge: 300, minTrades: 12, minBuyers: 8,
  maxSellRatioBps: 2500, minRunupBps: 0, maxRunupBps: 15_000,
  stakeLamports: 15_000_000n, minBuyLamports: 15_000_000n,
  takeProfitBps: 1500, stopLossBps: -1000,
  trailArmBps: 1200, trailBps: 900, maxHoldSlots: 300,
};
const MAX_A = 14;
const MAX_B = 24;
const MAX_TOTAL = 34;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
const STALE_SLOTS = 200;

interface Tape {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  devSold: boolean;
  trades: number;
  createPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  decided: boolean;
}

interface Held { tier: Tier; entrySlot: number; peakRatioBps: number; selling: boolean }

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let nA = 0;
let nB = 0;
let firstTs = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  return vToken === 0n ? 0 : Number(vQuote) / Number(vToken);
}

function qualifies(t: Tape, tier: Tier, slot: number, relaxed: boolean): boolean {
  const age = slot - t.createdSlot;
  if (age < tier.minAge || age > (relaxed ? tier.maxAge * 2 : tier.maxAge)) return false;
  if (t.devSold) return false;
  if (t.trades < tier.minTrades) return false;
  if (t.buyers.size < (relaxed ? Math.max(3, tier.minBuyers - 3) : tier.minBuyers)) return false;
  if (t.buyLamports === 0n) return false;
  if (Number(t.sellLamports * 10_000n / t.buyLamports) > (relaxed ? 4000 : tier.maxSellRatioBps)) return false;
  if (t.createPrice <= 0 || t.lastPrice <= 0) return false;
  const runupBps = Math.round((t.lastPrice / t.createPrice - 1) * 10_000);
  return runupBps >= tier.minRunupBps && runupBps <= (relaxed ? tier.maxRunupBps * 2 : tier.maxRunupBps);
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
    const elapsedSec = firstTs > 0 && nowTs > firstTs ? nowTs - firstTs : 0;
    const relaxed = elapsedSec > 3.5 * 3600 && nA + nB < 22;

    const devSoldNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          tapes.set(e.mint, {
            createdSlot: e.slot, creator: e.creator, buyers: new Set(),
            buyLamports: 0n, sellLamports: 0n, devSold: false, trades: 0,
            createPrice: p, lastPrice: p, lastTradeSlot: e.slot, decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (!t) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t = {
            createdSlot: e.slot, creator: e.creator, buyers: new Set(),
            buyLamports: 0n, sellLamports: 0n, devSold: false, trades: 0,
            createPrice: p, lastPrice: p, lastTradeSlot: e.slot, decided: true,
          };
          tapes.set(e.mint, t);
        }
        const amt = BigInt(e.quote_amount);
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (e.is_buy) {
          t.buyLamports += amt;
          if (e.user !== t.creator) t.buyers.add(e.user);
        } else {
          t.sellLamports += amt;
          if (e.user === t.creator) { t.devSold = true; devSoldNow.add(e.mint); }
        }
      }
    }

    // exits: one full sell per coin
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) { h = { tier: B, entrySlot: slot, peakRatioBps: 0, selling: false }; held.set(mint, h); }
      if (h.selling) continue;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || curve.complete) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * px;
      const ratioBps = pos.cost_lamports > 0n
        ? Math.round((value / Number(pos.cost_lamports) - 1) * 10_000) : 0;
      if (ratioBps > h.peakRatioBps) h.peakRatioBps = ratioBps;
      const tier = h.tier;
      const exit =
        devSoldNow.has(mint) ||
        ratioBps >= tier.takeProfitBps ||
        ratioBps <= tier.stopLossBps ||
        (h.peakRatioBps >= tier.trailArmBps && ratioBps <= h.peakRatioBps - tier.trailBps) ||
        slot - h.entrySlot >= tier.maxHoldSlots ||
        (t !== undefined && slot - t.lastTradeSlot >= STALE_SLOTS);
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.selling = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    // entries: A first (money), then paced B (guardrail)
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const bPaceCap = 4 + Math.floor(elapsedSec / 3600) * 4;
    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slots <= 0 || nA + nB >= MAX_TOTAL) break;
      if (e.event !== 'TradeEvent') continue;
      const t = tapes.get(e.mint);
      if (!t || t.decided || held.has(e.mint) || state.positions.has(e.mint)) continue;
      if (slot - t.createdSlot > A.maxAge && slot - t.createdSlot > B.maxAge * 2) { t.decided = true; continue; }
      let tier: Tier | null = null;
      if (nA < MAX_A && qualifies(t, A, slot, false)) tier = A;
      else if (nB < MAX_B && (relaxed || nB < bPaceCap) && qualifies(t, B, slot, relaxed)) tier = B;
      if (!tier) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < tier.minBuyLamports) continue;
      const amount = cap < tier.stakeLamports ? cap : tier.stakeLamports;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      t.decided = true;
      held.set(e.mint, { tier, entrySlot: slot, peakRatioBps: 0, selling: false });
      if (tier === A) nA += 1; else nB += 1;
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
