// Two-tier fee-frugal momentum sniper for the pumpfun-replay harness.
//
// The hello message fixes the economics: 10 SOL of paper capital, at most
// five open positions, one order capped at 1% of a curve's real SOL
// reserve, and a flat tx fee on every order sent. Fees therefore punish
// churn, so this bot sends exactly one buy and one full sell per coin and
// lets position size, not trade count, express conviction.
//
// Tier A is where the money is meant to be made: a coin that has survived
// its opening minutes (80-1200 slots old), attracted at least a dozen
// distinct buyers, and already repriced +80%..+700% from its create price
// while sells stay a minority and the creator has not dumped. Those get
// tickets up to 0.35 SOL and wide exits, because a coin that has proven
// demand needs room to run: take profit at +60%, stop at -25%, a trailing
// stop once the peak is well above entry, and a hard 1500-slot max hold.
//
// Tier B exists only to satisfy the 20-coin round-trip guardrail without
// paying volume fees: younger momentum coins at a 0.015 SOL ticket with
// tight exits (+15% / -10%), paced across the run so the guardrail is met
// steadily instead of in a fee-burning burst at the end. Its filters
// relax one notch late in the run only if entries trail the guardrail.
//
// Deterministic by construction: no clock, no randomness, no I/O beyond
// the orders returned for each batch. Every decision reads only the slot,
// the events in the batch, and state accumulated from earlier batches.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs

const TIER_A = {
  minAgeSlots: 80,
  maxAgeSlots: 1200,
  minBuyers: 12,
  minGain: 0.8, // +80% from create price
  maxGain: 7.0, // +700%: past this the move is spent, not starting
  minTrades: 25, // a dozen buyers in a handful of trades is a wash ring
  maxSellShare: 0.3, // sells must stay a clear minority of trades
  minBuyPressure: 2.5, // buy SOL must exceed sell SOL by this factor
  minRealReserveSol: 3,
  maxEntries: 10, // conviction is scarce; cap Tier A attempts
  maxTicketSol: 0.35,
  takeProfit: 0.6,
  stopLoss: -0.25,
  trailArm: 0.3, // trailing stop arms once peak gain reaches +30%
  trailDrop: 0.15, // sell when value falls 15% below its peak ratio
  maxHoldSlots: 1500,
};

const TIER_B = {
  minAgeSlots: 30,
  maxAgeSlots: 300,
  minBuyers: 8,
  minTrades: 12,
  minGain: 0.0,
  maxGain: 1.5,
  maxSellShare: 0.3,
  minBuyPressure: 3.0,
  ticketSol: 0.015,
  takeProfit: 0.15,
  stopLoss: -0.1,
  maxHoldSlots: 300,
  cooldownSlots: 200, // minimum slot gap between Tier B entries
  entryCap: 24, // stop feeding the guardrail once it is comfortably met
};

const GUARDRAIL_MINTS = 20;
const MIN_COUNTED_TICKET = 10_100_000n; // just over the 0.01 SOL bar
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 2000; // exits must fill; a rejected sell bleeds

// ------------------------------------------------------------------ state

interface CoinStats {
  mint: string;
  createdSlot: number;
  createPrice: number; // virtual quote per virtual token at create
  creator: string;
  creatorSold: boolean;
  buyers: Set<string>;
  buyTrades: number;
  sellTrades: number;
  buySol: number;
  sellSol: number;
  lastPrice: number;
  lastSlot: number;
  realReserveSol: number;
}

interface OpenTrade {
  tier: 'A' | 'B';
  entrySlot: number;
  peakRatio: number; // best estimated value / cost seen so far
}

const coins = new Map<string, CoinStats>();
const openTrades = new Map<string, OpenTrade>();
const attempted = new Set<string>(); // one buy per coin, ever
const pendingTier = new Map<string, 'A' | 'B'>(); // buy sent, fill unseen
const pendingSell = new Set<string>();
let firstSlot = -1;
let enteredMints = 0; // distinct coins we have sent a buy for
let tierAEntries = 0;
let lastTierBSlot = -1_000_000;
const STALE_SLOTS = 150; // no trades for this long: momentum is dead
const MAX_TOTAL_ENTRIES = 26; // fees tax count; 20 guardrail + headroom

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

// Fold this batch's events into the per-coin statistics. The shim has
// already updated reserves in state; here we keep what it does not:
// distinct buyers, buy/sell balance, creator behaviour, create price.
function absorbEvents(batch: Batch): string[] {
  const touched: string[] = [];
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      coins.set(event.mint, {
        mint: event.mint,
        createdSlot: event.slot,
        createPrice: priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        ),
        creator: event.creator,
        creatorSold: false,
        buyers: new Set<string>(),
        buyTrades: 0,
        sellTrades: 0,
        buySol: 0,
        sellSol: 0,
        lastPrice: priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        ),
        lastSlot: event.slot,
        realReserveSol: 0,
      });
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    let coin = coins.get(event.mint);
    if (coin === undefined) {
      // First seen through a trade: no create price, so no gain signal.
      // Record it anyway so a later position in it can still be managed.
      coin = {
        mint: event.mint,
        createdSlot: event.slot,
        createPrice: 0,
        creator: event.creator,
        creatorSold: false,
        buyers: new Set<string>(),
        buyTrades: 0,
        sellTrades: 0,
        buySol: 0,
        sellSol: 0,
        lastPrice: 0,
        lastSlot: event.slot,
        realReserveSol: 0,
      };
      coins.set(event.mint, coin);
    }
    const sol = Number(BigInt(event.quote_amount)) / 1_000_000_000;
    if (event.is_buy) {
      coin.buyTrades += 1;
      coin.buySol += sol;
      coin.buyers.add(event.user);
    } else {
      coin.sellTrades += 1;
      coin.sellSol += sol;
      if (event.user === coin.creator) coin.creatorSold = true;
    }
    coin.lastPrice = priceOf(
      BigInt(event.virtual_quote_reserves),
      BigInt(event.virtual_token_reserves),
    );
    coin.lastSlot = event.slot;
    coin.realReserveSol =
      Number(BigInt(event.real_quote_reserves)) / 1_000_000_000;
    touched.push(event.mint);
  }
  return touched;
}

// Reconcile fills: a filled buy opens a trade, a filled sell closes it,
// and a rejected or failed buy frees the coin's guardrail slot (but the
// coin itself stays attempted — retrying a refused coin just pays fees).
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const tier = pendingTier.get(fill.mint);
      pendingTier.delete(fill.mint);
      if (fill.status === 'filled') {
        openTrades.set(fill.mint, {
          tier: tier ?? 'B',
          entrySlot: batch.slot,
          peakRatio: 1,
        });
      } else {
        enteredMints = Math.max(0, enteredMints - 1);
      }
    } else {
      pendingSell.delete(fill.mint);
      if (fill.status === 'filled') openTrades.delete(fill.mint);
    }
  }
}

// Estimated liquidation ratio: current curve value of the holding over
// what it cost. Curve fees and price impact shave a few percent off the
// real sell, which the exit thresholds are set wide enough to absorb.
function valueRatio(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return null;
  if (holding.cost_lamports === 0n) return null;
  const spot = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (spot <= 0) return null;
  const value = Number(holding.token_amount) * spot;
  return value / Number(holding.cost_lamports);
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of openTrades) {
    const holding = state.positions.get(mint);
    if (holding === undefined) {
      openTrades.delete(mint); // flattened or completed by the harness
      continue;
    }
    if (pendingSell.has(mint)) continue;
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    const gain = ratio - 1;
    const heldSlots = slot - trade.entrySlot;
    const coin = coins.get(mint);
    // Creator dumping or a tape gone quiet ends the thesis at any tier:
    // waiting for the stop-loss only donates the remaining value to fees.
    let sell =
      (coin !== undefined && coin.creatorSold) ||
      (coin !== undefined && slot - coin.lastSlot >= STALE_SLOTS);
    if (trade.tier === 'A') {
      if (gain >= TIER_A.takeProfit) sell = true;
      else if (gain <= TIER_A.stopLoss) sell = true;
      else if (
        trade.peakRatio - 1 >= TIER_A.trailArm &&
        ratio <= trade.peakRatio * (1 - TIER_A.trailDrop)
      ) {
        sell = true;
      } else if (heldSlots >= TIER_A.maxHoldSlots) sell = true;
    } else {
      if (gain >= TIER_B.takeProfit) sell = true;
      else if (gain <= TIER_B.stopLoss) sell = true;
      else if (heldSlots >= TIER_B.maxHoldSlots) sell = true;
    }
    if (sell) {
      pendingSell.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function gainOf(coin: CoinStats): number {
  if (coin.createPrice <= 0 || coin.lastPrice <= 0) return -1;
  return coin.lastPrice / coin.createPrice - 1;
}

function sellShare(coin: CoinStats): number {
  const total = coin.buyTrades + coin.sellTrades;
  return total === 0 ? 1 : coin.sellTrades / total;
}

function isTierA(coin: CoinStats, slot: number): boolean {
  const age = slot - coin.createdSlot;
  if (age < TIER_A.minAgeSlots || age > TIER_A.maxAgeSlots) return false;
  if (coin.buyers.size < TIER_A.minBuyers) return false;
  if (coin.buyTrades + coin.sellTrades < TIER_A.minTrades) return false;
  const gain = gainOf(coin);
  if (gain < TIER_A.minGain || gain > TIER_A.maxGain) return false;
  if (sellShare(coin) > TIER_A.maxSellShare) return false;
  if (coin.creatorSold) return false;
  if (coin.buySol <= coin.sellSol * TIER_A.minBuyPressure) return false;
  if (coin.realReserveSol < TIER_A.minRealReserveSol) return false;
  return true;
}

// Ticket grows with proven demand (distinct buyers) and with how far the
// coin has already repriced, then the curve's own 1%-of-reserve order cap
// has the final say. Below a meaningful size the trade is not worth fees.
function tierATicket(state: BotState, coin: CoinStats): bigint | null {
  const demand = Math.min(0.08, coin.buyers.size * 0.003);
  const repricing = Math.min(0.04, gainOf(coin) * 0.01);
  const wanted = Math.min(TIER_A.maxTicketSol, 0.05 + demand + repricing);
  const cap = (state.maxBuyLamports(coin.mint) * 98n) / 100n;
  const ticket = solToLamports(wanted) < cap ? solToLamports(wanted) : cap;
  if (ticket < solToLamports(0.03)) return null;
  return ticket;
}

function isTierB(coin: CoinStats, slot: number, relaxed: boolean): boolean {
  const age = slot - coin.createdSlot;
  const maxAge = relaxed ? 600 : TIER_B.maxAgeSlots;
  if (age < TIER_B.minAgeSlots || age > maxAge) return false;
  if (coin.buyers.size < (relaxed ? 4 : TIER_B.minBuyers)) return false;
  if (coin.buyTrades + coin.sellTrades < TIER_B.minTrades) return false;
  const gain = gainOf(coin);
  if (gain < (relaxed ? -0.1 : TIER_B.minGain) || gain > TIER_B.maxGain) {
    return false;
  }
  if (sellShare(coin) > TIER_B.maxSellShare) return false;
  if (coin.creatorSold) return false;
  if (coin.buySol <= coin.sellSol * TIER_B.minBuyPressure) return false;
  return true;
}

// Pacing: the guardrail wants 20 round-tripped mints, so Tier B entries
// are budgeted against elapsed slots — roughly one new mint per 1200
// slots keeps the count on schedule without front-loading fees. Late in
// the run, if entries trail that schedule, the filters relax one notch.
function tierBDue(slot: number): { due: boolean; relaxed: boolean } {
  if (enteredMints >= TIER_B.entryCap) return { due: false, relaxed: false };
  if (slot - lastTierBSlot < TIER_B.cooldownSlots) {
    return { due: false, relaxed: false };
  }
  const elapsed = slot - firstSlot;
  const scheduled = 3 + Math.floor(elapsed / 1800);
  const due = enteredMints < Math.min(scheduled, GUARDRAIL_MINTS + 4);
  const relaxed = elapsed > 30_000 && enteredMints < GUARDRAIL_MINTS + 2;
  return { due: due || relaxed, relaxed };
}

function entryOrders(
  state: BotState,
  slot: number,
  touched: string[],
): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let freeCash = state.freeCashLamports();
  const seenThisBatch = new Set<string>();

  // Tier A first: scan only coins that traded in this batch, strongest
  // demand first, so a scarce position slot goes to the best signal.
  const candidates: CoinStats[] = [];
  for (const mint of touched) {
    if (seenThisBatch.has(mint)) continue;
    seenThisBatch.add(mint);
    if (attempted.has(mint) || openTrades.has(mint)) continue;
    const coin = coins.get(mint);
    if (coin !== undefined) candidates.push(coin);
  }
  candidates.sort((a, b) => b.buyers.size - a.buyers.size);

  for (const coin of candidates) {
    if (committed >= maxPositions) break;
    if (enteredMints >= MAX_TOTAL_ENTRIES) break;
    if (tierAEntries >= TIER_A.maxEntries) break;
    if (!isTierA(coin, slot)) continue;
    const ticket = tierATicket(state, coin);
    if (ticket === null) continue;
    if (ticket + state.txFeeLamports() > freeCash) continue;
    attempted.add(coin.mint);
    pendingTier.set(coin.mint, 'A');
    enteredMints += 1;
    tierAEntries += 1;
    committed += 1;
    freeCash -= ticket + state.txFeeLamports();
    orders.push({
      side: 'buy',
      mint: coin.mint,
      quote_lamports: ticket,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  // Then at most one Tier B filler, if pacing says one is due and a
  // position slot is spare. The ticket is the flat minimum that counts
  // toward the guardrail, trimmed to the curve's order cap.
  const pacing = tierBDue(slot);
  if (pacing.due && committed < maxPositions) {
    for (const coin of candidates) {
      if (attempted.has(coin.mint)) continue;
      if (!isTierB(coin, slot, pacing.relaxed)) continue;
      const cap = (state.maxBuyLamports(coin.mint) * 98n) / 100n;
      const wanted = solToLamports(TIER_B.ticketSol);
      const ticket = wanted < cap ? wanted : cap;
      if (ticket < MIN_COUNTED_TICKET) continue;
      if (ticket + state.txFeeLamports() > freeCash) continue;
      attempted.add(coin.mint);
      pendingTier.set(coin.mint, 'B');
      enteredMints += 1;
      lastTierBSlot = slot;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: ticket,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      break;
    }
  }
  return orders;
}

await runBot({
  onHello(state) {
    // Capital is 10 SOL; nothing to pre-position before the first batch.
    void state;
    void LAMPORTS_PER_SOL;
  },
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    absorbFills(batch);
    const touched = absorbEvents(batch);
    const sells = exitOrders(state, batch.slot);
    const buys = entryOrders(state, batch.slot, touched);
    return [...sells, ...buys];
  },
});
