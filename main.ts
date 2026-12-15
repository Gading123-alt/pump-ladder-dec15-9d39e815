// Near-completion broad-demand ladder: only coins whose real reserve has
// already climbed past 42 SOL with at least 20 distinct buyers and no whale
// dominance earn a large probe; ladder adds compound the position while the
// reserve keeps making new highs. Anti-rug exits are mechanical and fast:
// creator dump, flow reversal, reserve stall or drop, trailing peak, hard
// stop, and staged take-profits (40% at +40%, 40% at 3x, half near 76 SOL
// reserve). A small organic tier only opens late if round-trip count lags.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  // Tier A "launch rocket": reserve velocity is the completion signal. A coin
  // whose real reserve rockets past ~25-40 SOL in its first minutes is on a
  // bundled launch path; most such coins complete, the rest dump hard, so we
  // ladder hard while reserve climbs and bail the moment it stalls.
  rocketReserve: 42,
  rocketMaxAge: 20000,
  rocketCap: 0.5,           // max cost in a rocket, equity fraction
  // Tier B "broad demand": slower organic pumps, smaller cap.
  minReserve: 2.2,
  maxReserveEntry: 55,
  minBuyers: 999,
  minBuys: 18,
  maxWhaleShare: 0.5,
  minRunup: 1.08,
  maxRunup: 6,
  organicCap: 0.04,
  probeEquity: 0.015,
  addEquity: 0.05,
  addEverySlots: 10,
  exposureCap: 0.9,
  stopLoss: 0.9,
  trailArm: 1.2,
  trailKeep: 0.86,
  stallSlots: 300,
  reserveStallSlots: 200,   // rocket reserve must keep climbing
  maxHoldSlots: 10000,
  cooldownSlots: 400,
  maxEntriesPerCoin: 2,
  slippageBps: 500,
};

interface Coin {
  born: number;
  creator: string;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTrade: number;
  trades: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  buyerVolume: Map<string, number>;
  buyVolume: number;
  flowBuy: number;
  flowSell: number;
  flowSlot: number;
  creatorSold: number;
  creatorBought: number;
  reservePeak: number;
  entries: number;
  lastOrderSlot: number;
  lastExitSlot: number;
  entryPeakPrice: number;
  entrySlot: number;
  harvestStage: number;
  dead: boolean;
  rocket: boolean;
  lastReserveGain: number;
  reserveAtAdd: number;
}

const coins = new Map<string, Coin>();
let startSlot = -1;
let peakEquity = 0;
const enteredCoins = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function equityOf(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, hold] of state.positions) {
    total += Number(hold.token_amount) * priceOf(state, mint) * 0.987;
  }
  return total / SOL;
}

function decay(coin: Coin, slot: number): void {
  const gap = Math.max(0, slot - coin.flowSlot);
  if (gap > 0) {
    const f = Math.pow(0.5, gap / 140);
    coin.flowBuy *= f;
    coin.flowSell *= f;
    coin.flowSlot = slot;
  }
}

function observe(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = {
        born: e.slot, creator: '', firstPrice: 0, peakPrice: 0, lastPrice: 0,
        lastTrade: e.slot, trades: 0, buys: 0, sells: 0,
        buyers: new Set(), buyerVolume: new Map(), buyVolume: 0,
        flowBuy: 0, flowSell: 0, flowSlot: e.slot,
        creatorSold: 0, creatorBought: 0, reservePeak: 0,
        entries: 0, lastOrderSlot: -100000, lastExitSlot: -100000,
        entryPeakPrice: 0, entrySlot: -1, harvestStage: 0, dead: false,
        rocket: false, lastReserveGain: e.slot, reserveAtAdd: 0,
      };
      coins.set(e.mint, coin);
    }
    if (e.event === 'CreateEvent') {
      coin.born = e.slot;
      coin.creator = e.creator;
    } else if (e.event === 'CompleteEvent') {
      coin.dead = true;
    } else {
      decay(coin, e.slot);
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      coin.trades += 1;
      coin.lastTrade = e.slot;
      if (e.creator) coin.creator = e.creator;
      if (e.is_buy) {
        coin.buys += 1;
        coin.flowBuy += amount;
        coin.buyVolume += amount;
        coin.buyers.add(e.user);
        coin.buyerVolume.set(e.user, (coin.buyerVolume.get(e.user) ?? 0) + amount);
        if (e.user === coin.creator) coin.creatorBought += amount;
      } else {
        coin.sells += 1;
        coin.flowSell += amount;
        if (e.user === coin.creator) coin.creatorSold += amount;
      }
    }
    const px = priceOf(state, e.mint);
    if (px > 0) {
      if (coin.firstPrice === 0) coin.firstPrice = px;
      coin.lastPrice = px;
      if (px > coin.peakPrice) coin.peakPrice = px;
    }
    const res = reserveOf(state, e.mint);
    if (res > coin.reservePeak * 1.02) {
      coin.reservePeak = res;
      coin.lastReserveGain = e.slot;
    } else if (res > coin.reservePeak) coin.reservePeak = res;
  }
}

function whaleShare(coin: Coin): number {
  if (coin.buyVolume <= 0) return 1;
  let top = 0;
  for (const v of coin.buyerVolume.values()) if (v > top) top = v;
  return top / coin.buyVolume;
}

function momentumOk(coin: Coin, slot: number): boolean {
  decay(coin, slot);
  const flow = coin.flowBuy + coin.flowSell;
  if (flow <= 0) return false;
  return coin.flowSell / flow <= 0.42 && coin.flowBuy >= 0.25;
}

function entryScore(state: BotState, mint: string, coin: Coin, slot: number, loose: boolean): number {
  if (coin.dead || coin.entries >= P.maxEntriesPerCoin) return -1;
  if (slot - coin.lastExitSlot < P.cooldownSlots) return -1;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return -1;
  const reserve = reserveOf(state, mint);
  const age = slot - coin.born;
  // Tier A: launch rocket — reserve velocity beats every other signal.
  if (age <= P.rocketMaxAge && reserve >= P.rocketReserve && reserve <= 72 && coin.buyers.size >= 20 && whaleShare(coin) <= 0.4) {
    coin.rocket = true;
    return 1000 + reserve * 4 - age * 0.4 + Math.min(coin.buyers.size, 40);
  }
  // Tier B: broad-demand organic pump.
  if (coin.creatorSold > 0.5 && coin.creatorSold > coin.creatorBought * 0.6) return -1;
  if (coin.lastPrice > 0 && coin.lastPrice < coin.peakPrice * 0.85) return -1;
  if (age < 20 || age > 20000) return -1;
  if (reserve < (loose ? 1.2 : P.minReserve) || reserve > P.maxReserveEntry) return -1;
  if (coin.buyers.size < (loose ? 6 : P.minBuyers)) return -1;
  if (coin.buys < (loose ? 7 : P.minBuys)) return -1;
  if (whaleShare(coin) > P.maxWhaleShare) return -1;
  if (coin.firstPrice <= 0 || coin.lastPrice <= 0) return -1;
  const runup = coin.lastPrice / coin.firstPrice;
  if (runup < P.minRunup || runup > P.maxRunup) return -1;
  if (!momentumOk(coin, slot)) return -1;
  decay(coin, slot);
  const flowEdge = coin.flowBuy / (coin.flowBuy + coin.flowSell + 1e-9);
  return (
    Math.min(coin.buyers.size, 60) * 1.4 +
    flowEdge * 45 +
    Math.min(reserve, 40) * 0.9 +
    Math.min(coin.flowBuy, 12) * 2.2 -
    Math.max(0, runup - 3) * 4
  );
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot < 0) startSlot = batch.slot;
  observe(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const equity = Math.max(equityOf(state), 0.05);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const sizeScale = drawdown > 0.32 ? 0.35 : drawdown > 0.2 ? 0.6 : 1;
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;

  const pendingBuy = new Map<string, number>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      pendingBuy.set(p.order.mint, (pendingBuy.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / SOL);
    } else pendingSell.add(p.order.mint);
  }
  let exposure = 0;
  for (const hold of state.positions.values()) exposure += Number(hold.cost_lamports) / SOL;
  for (const v of pendingBuy.values()) exposure += v;

  // ---- exits first: free the five slots for fresher ladders ----
  for (const [mint, hold] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingSell.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    const px = priceOf(state, mint);
    if (px <= 0) continue;
    if (px > coin.entryPeakPrice) coin.entryPeakPrice = px;
    const cost = Number(hold.cost_lamports) / SOL;
    const value = Number(hold.token_amount) * px / SOL;
    const ratio = cost > 0 ? value / cost : 1;
    const avgPrice = hold.token_amount > 0n ? Number(hold.cost_lamports) / Number(hold.token_amount) : px;
    decay(coin, slot);
    const flow = coin.flowBuy + coin.flowSell;
    const sellShare = flow > 0 ? coin.flowSell / flow : 0;
    const reserve = reserveOf(state, mint);

    let sellFraction = 0;
    if (coin.creatorSold > 0.8 && coin.creatorSold > coin.creatorBought) sellFraction = 1;
    else if (px < avgPrice * P.stopLoss) sellFraction = 1;
    else if (ratio >= P.trailArm && px < coin.entryPeakPrice * P.trailKeep) sellFraction = 1;
    else if (sellShare > 0.58 && px < coin.entryPeakPrice * 0.92) sellFraction = 1;
    else if (slot - coin.lastTrade > P.stallSlots) sellFraction = 1;
    else if (coin.rocket && slot - coin.lastReserveGain > P.reserveStallSlots && reserve < 68) sellFraction = 1;
    else if (reserve < coin.reservePeak * 0.82 && ratio < 1.25) sellFraction = 1;
    else if (coin.entrySlot > 0 && slot - coin.entrySlot > P.maxHoldSlots) sellFraction = 1;
    else if (ratio >= 3.0 && coin.harvestStage < 2) { sellFraction = 0.4; coin.harvestStage = 2; }
    else if (ratio >= 1.4 && coin.harvestStage < 1) { sellFraction = 0.4; coin.harvestStage = 1; }
    else if (reserve >= 76 && coin.harvestStage < 3) { sellFraction = 0.5; coin.harvestStage = 3; }

    if (sellFraction > 0) {
      const tokens = sellFraction >= 1
        ? hold.token_amount
        : (hold.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
      if (tokens > 0n && free > tx) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.slippageBps });
        free -= tx;
        coin.lastOrderSlot = slot;
        if (sellFraction >= 1) coin.lastExitSlot = slot;
      }
    }
  }

  // ---- ladder adds on held winners: the compounding engine ----
  const held = [...state.positions.entries()]
    .map(([mint, hold]) => {
      const coin = coins.get(mint);
      const cost = Number(hold.cost_lamports) / SOL + (pendingBuy.get(mint) ?? 0);
      const value = Number(hold.token_amount) * priceOf(state, mint) / SOL;
      return { mint, coin, cost, ratio: cost > 0 ? value / cost : 0 };
    })
    .filter((h) => h.coin && !h.coin.dead)
    .sort((a, b) => b.ratio - a.ratio);

  for (const h of held) {
    if (orders.length >= maxOrders) break;
    const coin = h.coin as Coin;
    if (slot - coin.lastOrderSlot < P.addEverySlots) continue;
    if (pendingSell.has(h.mint)) continue;
    const curve = state.curves.get(h.mint);
    if (!curve || curve.complete) continue;
    const reserve = reserveOf(state, h.mint);
    const tierCap = coin.rocket ? P.rocketCap : P.organicCap;
    const posCap = Math.min(equity * tierCap, reserve * 0.18);
    if (h.cost >= posCap) continue;
    if (exposure >= equity * P.exposureCap) continue;
    if (h.ratio < 0.96) continue; // never average down a loser
    if (!coin.rocket && !momentumOk(coin, slot)) continue;
    if (coin.rocket && slot - coin.lastReserveGain > 90) continue;
    if (coin.reserveAtAdd > 0 && reserve < coin.reserveAtAdd * 1.08) continue;
    const px = priceOf(state, h.mint);
    if (px < coin.peakPrice * 0.86) continue;
    if (coin.creatorSold > 0.8 && coin.creatorSold > coin.creatorBought) continue;
    const cap = Number(state.maxBuyLamports(h.mint)) / SOL;
    const want = Math.min(
      cap * 0.98,
      equity * P.addEquity * sizeScale,
      posCap - h.cost,
      equity * P.exposureCap - exposure,
      free - tx,
    );
    if (want < 0.012) continue;
    orders.push({
      side: 'buy', mint: h.mint,
      quote_lamports: BigInt(Math.floor(want * SOL)),
      max_slippage_bps: P.slippageBps,
    });
    free -= want + tx;
    exposure += want;
    coin.lastOrderSlot = slot;
    coin.reserveAtAdd = reserve;
  }

  // ---- fresh probes into the best broad-demand coins ----
  const elapsed = slot - startSlot;
  const loose = enteredCoins.size < 22 && elapsed > 25000;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && drawdown < 0.42) {
    const seen = new Set<string>();
    const candidates: { mint: string; coin: Coin; score: number }[] = [];
    const consider = (mint: string) => {
      if (seen.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) return;
      seen.add(mint);
      const coin = coins.get(mint);
      if (!coin) return;
      const score = entryScore(state, mint, coin, slot, loose);
      if (score > 0) candidates.push({ mint, coin, score });
    };
    for (const e of batch.events) consider(e.mint);
    // Rockets can complete between their own trades: rescan young coins so a
    // rocket seen while all slots were full is not lost forever.
    for (const [mint, coin] of coins) {
      if (slot - coin.born <= P.rocketMaxAge && coin.reservePeak >= P.rocketReserve) consider(mint);
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (!cand.coin.rocket && slotsFree <= 1) continue; // keep a slot for rockets
      if (exposure >= equity * P.exposureCap) break;
      const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const probe = cand.coin.rocket ? equity * 0.12 : equity * P.probeEquity;
      const want = Math.min(cap * 0.98, probe * sizeScale, free - tx);
      if (want < 0.012) continue;
      orders.push({
        side: 'buy', mint: cand.mint,
        quote_lamports: BigInt(Math.floor(want * SOL)),
        max_slippage_bps: P.slippageBps,
      });
      free -= want + tx;
      exposure += want;
      slotsFree -= 1;
      cand.coin.entries += 1;
      cand.coin.entrySlot = slot;
      cand.coin.entryPeakPrice = cand.coin.lastPrice;
      cand.coin.harvestStage = 0;
      cand.coin.lastOrderSlot = slot;
      cand.coin.reserveAtAdd = reserveOf(state, cand.mint);
      enteredCoins.add(cand.mint);
    }
  }
  return orders;
}

await runBot({ onBatch });
