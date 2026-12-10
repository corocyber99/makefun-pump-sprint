// Proof-then-size bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Most launches die, and curve fees (~1.25% a side) plus the per-order tx fee
// punish spraying buys into fresh momentum: on the kit's dev window that lost
// heavily, and pyramiding into merely-green positions made it worse. Two
// sleeves survive that evidence. The grind sleeve only touches mature, liquid
// curves (age and real-reserve floors) showing one-sided buy flow, buys a tiny
// 0.02 SOL, and exits fast on a small take-profit, a tight stop, or a short
// time limit. The lottery sleeve buys the same tiny first clip on young
// launches whose creator bought a sane amount and has not sold, then adds real
// size only after the position has already proven itself (liquidation value
// well above cost), riding runners with a trailing stop. Adds in either
// sleeve require proof first; that single rule was worth several SOL on dev.
//
// A separate guardrail sleeve guarantees the minimum bar (a round trip of at
// least 0.01 SOL on at least 20 distinct coins): if completed plus in-flight
// qualifying coins lag a slot-based pace, it buys 0.012 SOL of a liquid curve
// and sells it as soon as the buy lands. Main-sleeve round trips count toward
// the same pace, so probes stop once the bar is safely covered.
//
// Deterministic: no clock, no randomness, no environment, no I/O. Decisions are
// a pure function of the hello/batch stream (slot numbers, not wall time).

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Curve fee used only to estimate liquidation value (protocol + creator bps).
const EST_FEE_BPS = 125n;

// --- main sleeve entry signal ---
const WINDOW_SLOTS = 45; // recent-flow lookback
const MIN_AGE_SLOTS = 3000; // let bundled launches dump first
const MAX_AGE_SLOTS = 30_000;
const MIN_REAL_SOL = 15n * SOL;
const MAX_REAL_SOL = 80n * SOL;
const MIN_NET_FLOW = (SOL * 8n) / 10n; // 0.8 SOL net in over the window
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_BUY_SHARE = 0.9; // buy SOL / all SOL in window
const MIN_PRICE_UP = 0.04;
const MAX_PRICE_UP = 1.2;
const NEAR_HIGH = 0.92;
const MAX_BUYER_SHARE = 0.65;

// --- sizing ---
const FIRST_BUY = (SOL * 2n) / 100n; // 0.02 SOL, further capped at 1% of real reserve
const ADD_BUY = SOL / 4n; // 0.25 SOL per add
const MAX_STAKE = (SOL * 12n) / 10n; // 1.2 SOL committed per coin
const MIN_BUY = SOL / 100n; // 0.01 SOL: below this the tx fee dominates
const MAX_MAIN_POSITIONS = 2; // one slot of the 5-position cap stays for probes
const MAX_EXPOSURE = (SOL * 45n) / 10n; // 4.5 SOL at cost across positions
const ADD_GAP_SLOTS = 8;
const ADD_MIN_RATIO = 1.4; // only pyramid a position that is not under water
const BUY_SLIPPAGE_BPS = 1200;

// --- exits (ratios of estimated liquidation value to cost) ---
const STOP_RATIO = 0.94;
const TRAIL_ARM = 1.18;
const TRAIL_KEEP = 0.8; // exit below 80% of the peak ratio once armed
const HARD_TAKE_RATIO = 1.12;
const MAX_HOLD_SLOTS = 150;
const MAX_HOLD_HARD_SLOTS = 6000;
const COOLDOWN_SLOTS = 300;
const MAX_ENTRIES_PER_MINT = 2;

// --- guardrail probes ---
const PROBE_BUY = (SOL * 11n) / 1000n; // 0.011 SOL, just over the 0.01 round-trip bar
const PROBE_MIN_REAL = 5n * SOL;
const PROBE_TARGET_COINS = 21; // bar is 20; keep a margin for failed txs
const PROBE_PACE_SLOTS = 350; // one more qualifying coin expected per this many slots
const PROBE_START_SLOT = 150;

// --- lottery sleeve: young launches, tiny first clip, size only on proof ---
const LOTTERY_MAX_AGE = 30;
const LOTTERY_MIN_REAL = 2n * SOL;
const LOTTERY_MAX_REAL = 6n * SOL;
const LOTTERY_MIN_DEV_BUY = SOL / 100n;
const LOTTERY_MAX_DEV_BUY = 2n * SOL;
const LOTTERY_MAX_RUNUP = 1.35; // price over create price at entry
const LOTTERY_MIN_BUYERS = 2;
const LOTTERY_MAX_SELL_RATIO = 0.3;
const LOTTERY_MAX_POSITIONS = 2;
const LOTTERY_MAX_ENTRIES = 40; // bounds total first-clip downside
const LOTTERY_ADD_RATIO = 1.5;
const LOTTERY_ADD_BUY = (SOL * 3n) / 10n;
const LOTTERY_MAX_STAKE = (SOL * 18n) / 10n;
const LOTTERY_STOP_RATIO = 0.85;
const LOTTERY_TRAIL_ARM = 1.3;
const LOTTERY_TRAIL_KEEP = 0.75;
const LOTTERY_HARD_TAKE = 3;
const LOTTERY_MAX_HOLD = 400;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  price: number; // virtual quote / virtual token, post-trade
}

interface Coin {
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: Pubkey | null;
  creatorSold: boolean;
  createPrice: number;
  devBuy: bigint;
  earlyBuyers: Set<Pubkey>;
  boughtSol: bigint;
  soldSol: bigint;
  tape: TapeTrade[];
  entries: number;
  coolUntil: number;
  lastTradeSlot: number;
}

interface Held {
  kind: 'main' | 'lottery' | 'probe';
  entrySlot: number;
  committed: bigint; // buy lamports sent for this position (filled or not)
  peakRatio: number;
  lastBuySlot: number;
  lastBuyPrice: number;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const qualifyingBuys = new Set<Pubkey>(); // filled buys >= 0.01 SOL
  const roundTrips = new Set<Pubkey>(); // qualifying buy later sold (filled)
  let firstSlot: number | null = null;
  let lotteryEntries = 0;

  const coinOf = (mint: Pubkey, slot = 0): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = {
        createdSlot: null, firstSeenSlot: slot, creator: null, creatorSold: false, createPrice: 0,
        devBuy: 0n, earlyBuyers: new Set(), boughtSol: 0n, soldSol: 0n,
        tape: [], entries: 0, coolUntil: 0, lastTradeSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  // Estimated SOL back from selling the whole position now, curve fee deducted.
  // Constant-product on virtual reserves: out = vq * t / (vt + t).
  const liquidationRatio = (state: BotState, mint: Pubkey): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.cost_lamports === 0n) return null;
    const t = pos.token_amount;
    const gross = (curve.virtual_quote_reserves * t) / (curve.virtual_token_reserves + t);
    const net = gross - (gross * EST_FEE_BPS) / 10_000n;
    return Number(net) / Number(pos.cost_lamports);
  };

  interface Flow {
    net: bigint;
    buys: number;
    buyers: Set<Pubkey>;
    buySol: bigint;
    allSol: bigint;
    maxBuyerSol: bigint;
    startPrice: number;
    highPrice: number;
    creatorSoldInWindow: boolean;
  }

  const flowOf = (coin: Coin, slot: number, window: number): Flow => {
    const f: Flow = {
      net: 0n, buys: 0, buyers: new Set(), buySol: 0n, allSol: 0n,
      maxBuyerSol: 0n, startPrice: 0, highPrice: 0, creatorSoldInWindow: false,
    };
    const byBuyer = new Map<Pubkey, bigint>();
    for (const t of coin.tape) {
      if (t.slot <= slot - window) continue;
      if (f.startPrice === 0) f.startPrice = t.price;
      if (t.price > f.highPrice) f.highPrice = t.price;
      f.allSol += t.sol;
      if (t.isBuy) {
        f.net += t.sol;
        f.buys += 1;
        f.buyers.add(t.user);
        f.buySol += t.sol;
        const sum = (byBuyer.get(t.user) ?? 0n) + t.sol;
        byBuyer.set(t.user, sum);
        if (sum > f.maxBuyerSol) f.maxBuyerSol = sum;
      } else {
        f.net -= t.sol;
        if (coin.creator !== null && t.user === coin.creator) f.creatorSoldInWindow = true;
      }
    }
    return f;
  };

  const pendingMints = (state: BotState): Set<Pubkey> => {
    const s = new Set<Pubkey>();
    for (const p of state.pending.values()) s.add(p.order.mint);
    return s;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // --- fold fills into bookkeeping ---
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= SOL / 100n) {
          qualifyingBuys.add(fill.mint);
        }
        if (fill.side === 'sell' && qualifyingBuys.has(fill.mint)) {
          roundTrips.add(fill.mint);
        }
      }
      // Positions that vanished (sold, completed, written off) leave `held`.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
          const h = held.get(mint);
          held.delete(mint);
          if (h?.kind === 'main') coinOf(mint).coolUntil = slot + COOLDOWN_SLOTS;
        }
      }

      // --- fold events into tapes ---
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        const coin = coinOf(e.mint, e.slot);
        if (e.event === 'CreateEvent') {
          coin.createdSlot = e.slot;
          coin.creator = e.creator;
          const vt = BigInt(e.virtual_token_reserves);
          coin.createPrice = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
        } else if (e.event === 'TradeEvent') {
          traded.add(e.mint);
          coin.lastTradeSlot = e.slot;
          const vt = BigInt(e.virtual_token_reserves);
          const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
          const amount = BigInt(e.quote_amount);
          coin.tape.push({ slot: e.slot, isBuy: e.is_buy, sol: amount, user: e.user, price });
          if (e.is_buy) {
            coin.boughtSol += amount;
            if (coin.creator !== null && e.user === coin.creator) coin.devBuy += amount;
            else coin.earlyBuyers.add(e.user);
          } else {
            coin.soldSol += amount;
          }
          if (!e.is_buy && coin.creator !== null && e.user === coin.creator) coin.creatorSold = true;
          // Keep only what the windows and exits can still read.
          while (coin.tape.length > 0 && coin.tape[0].slot <= slot - 400) coin.tape.shift();
          if (coin.tape.length > 600) coin.tape.splice(0, coin.tape.length - 600);
        }
      }

      const pending = pendingMints(state);

      // --- exits first: they free position slots and cash ---
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        if (!pos || pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue; // harness closes completed curves itself
        let sell = false;
        if (h.kind === 'probe') {
          sell = true; // round trip done as soon as the buy has landed
        } else {
          const ratio = liquidationRatio(state, mint);
          if (ratio !== null) {
            if (ratio > h.peakRatio) h.peakRatio = ratio;
            const coin = coinOf(mint);
            const flow = flowOf(coin, slot, 30);
            const heldSlots = slot - h.entrySlot;
            const lottery = h.kind === 'lottery';
            const stop = lottery ? LOTTERY_STOP_RATIO : STOP_RATIO;
            const take = lottery ? LOTTERY_HARD_TAKE : HARD_TAKE_RATIO;
            const trailArm = lottery ? LOTTERY_TRAIL_ARM : TRAIL_ARM;
            const trailKeep = lottery ? LOTTERY_TRAIL_KEEP : TRAIL_KEEP;
            const maxHold = lottery ? LOTTERY_MAX_HOLD : MAX_HOLD_SLOTS;
            if (ratio <= stop) sell = true;
            else if (ratio >= take) sell = true;
            else if (h.peakRatio >= trailArm && ratio <= h.peakRatio * trailKeep) sell = true;
            else if (flow.creatorSoldInWindow && ratio < 1.2) sell = true;
            else if (flow.net < -(SOL / 2n) && ratio < 1.1) sell = true;
            else if (heldSlots > maxHold && ratio < 1.05) sell = true;
            else if (heldSlots > MAX_HOLD_HARD_SLOTS && ratio < 1.3) sell = true;
            else if (slot - coin.lastTradeSlot > 900 && ratio < 1) sell = true;
          }
        }
        if (sell) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          pending.add(mint);
          freeCash -= txFee;
        }
      }

      // --- adds: pyramid only into continuing strength ---
      let exposure = 0n;
      for (const pos of state.positions.values()) exposure += pos.cost_lamports;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
      }
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        if (h.kind === 'probe' || pending.has(mint) || !state.positions.has(mint)) continue;
        const maxStake = h.kind === 'lottery' ? LOTTERY_MAX_STAKE : MAX_STAKE;
        const addRatio = h.kind === 'lottery' ? LOTTERY_ADD_RATIO : ADD_MIN_RATIO;
        if (slot - h.lastBuySlot < ADD_GAP_SLOTS || h.committed >= maxStake) continue;
        const ratio = liquidationRatio(state, mint);
        const price = priceOf(state, mint);
        const flow = flowOf(coinOf(mint), slot, WINDOW_SLOTS);
        if (ratio === null || ratio < addRatio) continue;
        if (h.lastBuyPrice > 0 && price < h.lastBuyPrice * 0.98) continue;
        if (flow.net <= 0n) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = h.kind === 'lottery' ? LOTTERY_ADD_BUY : ADD_BUY;
        if (amount > cap) amount = cap;
        if (amount > maxStake - h.committed) amount = maxStake - h.committed;
        if (amount < MIN_BUY || exposure + amount > MAX_EXPOSURE) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        pending.add(mint);
        h.committed += amount;
        h.lastBuySlot = slot;
        h.lastBuyPrice = price;
        exposure += amount;
        freeCash -= amount + txFee;
      }

      // --- new main entries, strongest flow first ---
      const mainOpen = [...held.values()].filter((h) => h.kind === 'main').length;
      let mainSlots = MAX_MAIN_POSITIONS - mainOpen;
      if (mainSlots > 0 && orders.length < maxOrders) {
        interface Candidate { mint: Pubkey; score: number }
        const candidates: Candidate[] = [];
        for (const mint of traded) {
          if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          const coin = coinOf(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          // Age from creation, or from first sight for a curve first seen
          // through a trade (its CreateEvent predates the window).
          const age = slot - (coin.createdSlot ?? coin.firstSeenSlot);
          if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
          if (coin.entries >= MAX_ENTRIES_PER_MINT || slot < coin.coolUntil) continue;
          if (coin.creatorSold) continue;
          if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) continue;
          const flow = flowOf(coin, slot, WINDOW_SLOTS);
          if (flow.net < MIN_NET_FLOW || flow.buys < MIN_BUYS || flow.buyers.size < MIN_BUYERS) continue;
          if (flow.allSol === 0n || Number(flow.buySol) / Number(flow.allSol) < MIN_BUY_SHARE) continue;
          if (flow.buySol === 0n || Number(flow.maxBuyerSol) / Number(flow.buySol) > MAX_BUYER_SHARE) continue;
          const price = priceOf(state, mint);
          if (flow.startPrice <= 0 || price <= 0) continue;
          const up = price / flow.startPrice - 1;
          if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
          if (flow.highPrice > 0 && price < flow.highPrice * NEAR_HIGH) continue;
          candidates.push({ mint, score: Number(flow.net) * (1 + up) });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const { mint } of candidates) {
          if (mainSlots <= 0 || orders.length >= maxOrders) break;
          const cap = state.maxBuyLamports(mint);
          const amount = cap < FIRST_BUY ? cap : FIRST_BUY;
          if (amount < MIN_BUY) continue;
          if (exposure + amount > MAX_EXPOSURE || freeCash < amount + txFee) continue;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          pending.add(mint);
          const coin = coinOf(mint);
          coin.entries += 1;
          held.set(mint, {
            kind: 'main', entrySlot: slot, committed: amount,
            peakRatio: 0, lastBuySlot: slot, lastBuyPrice: priceOf(state, mint),
          });
          exposure += amount;
          freeCash -= amount + txFee;
          mainSlots -= 1;
        }
      }

      // --- lottery entries: young launches with a sane creator footprint ---
      const lotteryOpen = [...held.values()].filter((h) => h.kind === 'lottery').length;
      if (lotteryOpen < LOTTERY_MAX_POSITIONS && lotteryEntries < LOTTERY_MAX_ENTRIES && orders.length < maxOrders) {
        for (const mint of traded) {
          if (orders.length >= maxOrders || lotteryEntries >= LOTTERY_MAX_ENTRIES) break;
          if ([...held.values()].filter((h) => h.kind === 'lottery').length >= LOTTERY_MAX_POSITIONS) break;
          if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          const coin = coinOf(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || coin.createdSlot === null || coin.createPrice <= 0) continue;
          const age = slot - coin.createdSlot;
          if (age < 2 || age > LOTTERY_MAX_AGE) continue;
          if (coin.entries > 0 || coin.creatorSold) continue;
          if (curve.real_quote_reserves < LOTTERY_MIN_REAL || curve.real_quote_reserves > LOTTERY_MAX_REAL) continue;
          if (coin.devBuy < LOTTERY_MIN_DEV_BUY || coin.devBuy > LOTTERY_MAX_DEV_BUY) continue;
          if (coin.earlyBuyers.size < LOTTERY_MIN_BUYERS) continue;
          if (coin.boughtSol === 0n || Number(coin.soldSol) / Number(coin.boughtSol) > LOTTERY_MAX_SELL_RATIO) continue;
          const price = priceOf(state, mint);
          if (price <= 0 || price / coin.createPrice > LOTTERY_MAX_RUNUP) continue;
          const cap = state.maxBuyLamports(mint);
          const amount = cap < FIRST_BUY ? cap : FIRST_BUY;
          if (amount < MIN_BUY) continue;
          if (exposure + amount > MAX_EXPOSURE || freeCash < amount + txFee) continue;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          pending.add(mint);
          coin.entries += 1;
          lotteryEntries += 1;
          held.set(mint, {
            kind: 'lottery', entrySlot: slot, committed: amount,
            peakRatio: 0, lastBuySlot: slot, lastBuyPrice: price,
          });
          exposure += amount;
          freeCash -= amount + txFee;
        }
      }

      // --- guardrail probe if qualifying coins lag the pace ---
      const elapsed = slot - (firstSlot ?? slot);
      const inFlightQualifying = new Set<Pubkey>(roundTrips);
      for (const mint of qualifyingBuys) inFlightQualifying.add(mint);
      for (const [mint, h] of held) if (h.committed >= SOL / 100n) inFlightQualifying.add(mint);
      const desired = Math.min(
        PROBE_TARGET_COINS,
        Math.floor(Math.max(0, elapsed - PROBE_START_SLOT) / PROBE_PACE_SLOTS) + 1,
      );
      const probeOpen = [...held.values()].some((h) => h.kind === 'probe');
      if (
        elapsed >= PROBE_START_SLOT && !probeOpen &&
        inFlightQualifying.size < desired &&
        orders.length < maxOrders &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
        freeCash >= PROBE_BUY + txFee
      ) {
        // Most liquid recently-traded curve we have not already qualified on.
        let best: Pubkey | null = null;
        let bestReal = 0n;
        for (const mint of traded) {
          if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          if (inFlightQualifying.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || curve.real_quote_reserves < PROBE_MIN_REAL) continue;
          if (state.maxBuyLamports(mint) < PROBE_BUY) continue;
          if (curve.real_quote_reserves > bestReal) {
            bestReal = curve.real_quote_reserves;
            best = mint;
          }
        }
        if (best !== null) {
          orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_BUY, max_slippage_bps: 3000 });
          held.set(best, {
            kind: 'probe', entrySlot: slot, committed: PROBE_BUY,
            peakRatio: 0, lastBuySlot: slot, lastBuyPrice: priceOf(state, best),
          });
        }
      }

      return orders;
    },
  };
}
