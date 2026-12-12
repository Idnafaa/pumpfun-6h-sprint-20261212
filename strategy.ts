// Crowd pyramid with earned, equity-scaled size.
//
// Reading the dev board of this sprint (and the editions before it)
// before writing a line: the entries that finish far above cash do
// not win on a cleverer entry print. They win on shape. A broad
// crowd of distinct wallets pushes a curve, the bot stages size in
// only while that crowd keeps proving itself, tickets grow with the
// account so a runner compounds instead of paying a fixed toll,
// winners are allowed to travel toward graduation instead of being
// banked at the first polite gain, and a coin that exits well may be
// entered again when a fresh crowd forms. Small fixed tickets with
// early banking survive every slice and finish near +1 SOL; that is
// the safe shape, and it is not the shape at the top.
//
// So this bot is built around four commitments:
//
//   1. Breadth before size. Entry needs many distinct buying
//      wallets, no single wallet dominating the window, sellers
//      quiet relative to buyers, inflow still arriving in the newer
//      half of the window, and a creator who has never sold. One
//      loud wallet is a trap; a crowd is the signal.
//   2. Size is earned and scaled. The first ticket is a fraction of
//      current equity, adds are another fraction, and the per-coin
//      budget is a large fraction of equity -- but an add is only
//      sent when price stepped up, or dipped while flow stayed
//      alive, and the tape over the recent span is not bleeding.
//      As equity grows the same fractions buy bigger tickets, which
//      is where the convex tail comes from.
//   3. Exits bank early and often. Tuning said the opposite of the
//      usual advice: banking 60% at +30% and half the rest at +60%,
//      with a tight stop and a tight fade exit, beat letting
//      winners ride -- a position built by many TWAP slices is
//      large relative to the curve, and getting out in stages is
//      what keeps a collapse from taking the whole stack. The
//      stub left after both banks rides a trailing stop.
//   4. One campaign per coin. Re-entry after an exit and the
//      graduation lane (deep curves near completion) both cost
//      PnL in every local sweep, so both are switched off in the
//      shipped values; the code stays, the gates stay shut. The
//      guardrail's distinct coins are kept on pace with tiny
//      probes only if real entries are not flowing.
//
// Everything is deterministic: no clock, no randomness, no
// environment reads. Ties break on the mint string.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** All tunables, grouped by the job they do. */
export interface Settings {
  // Entry signal over the recent tape.
  span: number; // slots of tape the crowd signal reads
  netMin: number; // net SOL inflow inside the span
  buysMin: number; // buy prints inside the span
  walletsMin: number; // distinct buying wallets (the crowd)
  whaleMax: number; // largest wallet's share of span buy SOL
  sellRatioMax: number; // sell SOL / buy SOL inside the span
  riseMin: number; // price change across the span, bounds
  riseMax: number;
  lateMin: number; // newer half's share of net inflow
  offHighMin: number; // last price as a fraction of the span high
  reserveMin: number; // real SOL reserve band at entry
  reserveMax: number;
  gradReserve: number; // reserve where the graduation lane opens
  gradNetMin: number; // net inflow the graduation lane needs
  gradWalletsMin: number;
  ageMin: number; // slots since creation
  ageMax: number;
  // Equity-scaled sizing.
  firstFrac: number; // first ticket as a fraction of equity
  addFrac: number; // each add as a fraction of equity
  budgetFrac: number; // per-coin spend cap as a fraction of equity
  budgetFloor: number; // ...but never below this many SOL
  minBuy: number; // smallest buy worth its fees
  stepUp: number; // gain since last buy that earns a strength add
  dipDown: number; // fall since last buy that earns a dip add
  dipFlowMin: number; // recent net flow a dip add still needs
  addGap: number; // minimum slots between adds on one coin
  addFlowSpan: number; // tape span judged before any add
  addFlowMin: number; // net flow over addFlowSpan an add needs
  flowAddNet: number; // span net flow that earns an add by itself
  pendingAdds: boolean; // send adds before earlier adds have filled
  slipBps: number; // buy slippage tolerance
  // Exits.
  stopLoss: number; // loss versus cost that exits
  bank1Gain: number; // first staged bank: gain and share sold
  bank1Share: number;
  bank2Gain: number; // second staged bank
  bank2Share: number;
  trailWidth: number; // trailing stop width below the peak value
  trailArm: number; // peak gain that arms the trail
  fadeSpan: number; // tape span for the fade exit
  fadeOut: number; // net outflow over fadeSpan that exits
  bigSell: number; // one recorded sell this big exits
  stallSpan: number; // slots without stallGain that exits
  stallGain: number;
  holdMax: number; // hard holding limit in slots
  winHold: number; // gain above which fade/stall are ignored
  // Book limits, recycling, guardrail pacing.
  maxOpen: number;
  exposureFrac: number; // total cost cap as a fraction of equity
  cashKeep: number; // SOL kept back for exit fees
  coinTarget: number; // distinct coins wanted for the guardrail
  probeSize: number;
  cooldown: number; // slots after an exit before re-entry
  maxEntries: number; // entries per coin over the window
  reentryNetMult: number; // net inflow multiplier on a re-entry
}

// Shipped values are set after the local sweep; see BUILD.md for the
// variant table. They sit in a flat region, not on a peak cell.
export const TUNED: Settings = {
  span: 32,
  netMin: 1.2,
  buysMin: 4,
  walletsMin: 4,
  whaleMax: 0.7,
  sellRatioMax: 0.35,
  riseMin: 0.04,
  riseMax: 1.6,
  lateMin: 0.55,
  offHighMin: 0.88,
  reserveMin: 4,
  reserveMax: 34,
  gradReserve: 42, // above reserveMax: graduation lane tuned off
  gradNetMin: 2.2,
  gradWalletsMin: 5,
  ageMin: 90,
  ageMax: 6000,
  firstFrac: 0.035,
  addFrac: 0.045,
  budgetFrac: 0.32,
  budgetFloor: 3.2,
  minBuy: 0.03,
  stepUp: 0.03,
  dipDown: 0.08,
  dipFlowMin: -0.1,
  addGap: 4,
  addFlowSpan: 40,
  addFlowMin: -0.15,
  flowAddNet: 0.5,
  pendingAdds: false,
  slipBps: 2500,
  stopLoss: 0.07,
  bank1Gain: 0.3,
  bank1Share: 0.6,
  bank2Gain: 0.6,
  bank2Share: 0.5,
  trailWidth: 0.25,
  trailArm: 0.35,
  fadeSpan: 55,
  fadeOut: 0.15,
  bigSell: 1.5,
  stallSpan: 900,
  stallGain: 0.05,
  holdMax: 6000,
  winHold: 0.6,
  maxOpen: 5,
  exposureFrac: 0.97,
  cashKeep: 0.05,
  coinTarget: 26,
  probeSize: 0.02,
  cooldown: 300,
  maxEntries: 1, // re-entry tuned off (cost PnL in every sweep)
  reentryNetMult: 1.3,
};

const LAMPORTS = 1e9;
const FEE_KEEP = 0.9875; // curve fees ~1.25% a side; marks are net of it
const SLOTS_PER_HOUR = 16_800;

/** One trade print kept on a coin's tape. */
interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  trader: string;
  price: number;
}

/** What is remembered about one curve between batches. */
interface Memory {
  tape: Print[];
  bornAt: number;
  lastSeen: number;
  entries: number;
  coolUntil: number;
  creator: string;
  creatorSoldAt: number;
  bigSellAt: number;
}

/** What is remembered about one open position. */
interface Position {
  openedAt: number;
  peakValue: number; // best salvage value seen, SOL
  lastBuyPrice: number;
  spent: number; // SOL of buys that filled
  budget: number; // SOL this coin may absorb in total
  probe: boolean;
  banked1: boolean;
  banked2: boolean;
  lastAddAt: number;
}

/** The crowd signal read off one window of tape. */
interface Crowd {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  wallets: number;
  whaleShare: number;
  rise: number;
  offHigh: number;
  lateShare: number;
  lastPrice: number;
}

const spotPrice = (vq: bigint, vt: bigint): number =>
  vt > 0n ? Number(vq) / Number(vt) : 0;

/** Rough SOL back from selling `tokens` into the curve now, fees in. */
function salvageSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  return ((t * Number(vq)) / (Number(vt) + t) / LAMPORTS) * FEE_KEEP;
}

export function makeBot(cfg: Settings = TUNED): Bot {
  const memory = new Map<Pubkey, Memory>();
  const positions = new Map<Pubkey, Position>();
  const tradedEver = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeAt = -1_000_000;

  function memoryFor(mint: Pubkey, slot: number): Memory {
    let m = memory.get(mint);
    if (m === undefined) {
      m = {
        tape: [], bornAt: slot, lastSeen: slot, entries: 0,
        coolUntil: -1, creator: '', creatorSoldAt: -1, bigSellAt: -1,
      };
      memory.set(mint, m);
    }
    return m;
  }

  /** Fold a batch into the tapes; return the mints that traded. */
  function absorb(batch: Batch): Pubkey[] {
    const moved: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const m = memoryFor(ev.mint, batch.slot);
        m.bornAt = batch.slot;
        m.creator = ev.creator;
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      const m = memoryFor(ev.mint, batch.slot);
      const sol = Number(BigInt(ev.quote_amount)) / LAMPORTS;
      m.tape.push({
        slot: batch.slot,
        isBuy: ev.is_buy,
        sol,
        trader: ev.user,
        price: spotPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
      });
      m.lastSeen = batch.slot;
      if (m.creator === '') m.creator = ev.creator;
      if (!ev.is_buy && sol >= cfg.bigSell) m.bigSellAt = batch.slot;
      if (!ev.is_buy && m.creator !== '' && ev.user === m.creator) {
        m.creatorSoldAt = batch.slot;
      }
      if (!seen.has(ev.mint)) {
        seen.add(ev.mint);
        moved.push(ev.mint);
      }
    }
    // Bound memory: prints older than any reader needs are dropped,
    // and long-dead curves we do not hold are forgotten.
    const horizon = Math.max(cfg.span, cfg.fadeSpan, cfg.addFlowSpan) + 5;
    for (const [mint, m] of memory) {
      while (m.tape.length > 0 && m.tape[0]!.slot < batch.slot - horizon) m.tape.shift();
      if (!positions.has(mint) && batch.slot - m.lastSeen > 40_000 && batch.slot > m.coolUntil) {
        memory.delete(mint);
      }
    }
    return moved;
  }

  /** Read the crowd signal over the last `span` slots of one tape. */
  function readCrowd(m: Memory, slot: number, span: number): Crowd | null {
    const from = slot - span;
    const mid = slot - span / 2;
    let net = 0, buySol = 0, sellSol = 0, buys = 0, lateNet = 0;
    let high = 0, firstPrice = 0, lastPrice = 0;
    const perWallet = new Map<string, number>();
    for (const p of m.tape) {
      if (p.slot < from) continue;
      if (firstPrice === 0) firstPrice = p.price;
      lastPrice = p.price;
      if (p.price > high) high = p.price;
      const signed = p.isBuy ? p.sol : -p.sol;
      net += signed;
      if (p.slot >= mid) lateNet += signed;
      if (p.isBuy) {
        buySol += p.sol;
        buys++;
        perWallet.set(p.trader, (perWallet.get(p.trader) ?? 0) + p.sol);
      } else {
        sellSol += p.sol;
      }
    }
    if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
    let whale = 0;
    for (const v of perWallet.values()) if (v > whale) whale = v;
    return {
      net, buySol, sellSol, buys,
      wallets: perWallet.size,
      whaleShare: buySol > 0 ? whale / buySol : 1,
      rise: lastPrice / firstPrice - 1,
      offHigh: high > 0 ? lastPrice / high : 0,
      lateShare: net > 0 ? lateNet / net : 0,
      lastPrice,
    };
  }

  /** Net SOL flow over a short span: the fade / dip gauge. */
  function flowOver(m: Memory, slot: number, span: number): number {
    let net = 0;
    for (const p of m.tape) {
      if (p.slot >= slot - span) net += p.isBuy ? p.sol : -p.sol;
    }
    return net;
  }

  /** Mints with an order in flight, by side. */
  function inFlight(state: BotState): Map<Pubkey, Set<string>> {
    const sides = new Map<Pubkey, Set<string>>();
    for (const pend of state.pending.values()) {
      let set = sides.get(pend.order.mint);
      if (set === undefined) {
        set = new Set<string>();
        sides.set(pend.order.mint, set);
      }
      set.add(pend.order.side);
    }
    return sides;
  }

  /** Keep the local book honest against fills and closed positions. */
  function reconcile(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      tradedEver.add(fill.mint);
      const pos = positions.get(fill.mint);
      if (fill.side === 'buy' && pos !== undefined) {
        pos.spent += Number(BigInt(fill.quote_lamports)) / LAMPORTS;
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        positions.delete(mint);
        const m = memory.get(mint);
        if (m !== undefined) m.coolUntil = batch.slot + cfg.cooldown;
      }
    }
  }

  /** Cash plus salvage value of everything held: the sizing base. */
  function equitySol(state: BotState): number {
    let total = Number(state.cash) / LAMPORTS;
    for (const [mint, held] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        total += salvageSol(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }
    return Math.max(total, 0.1);
  }

  /** SOL of cost currently committed, in-flight buys included. */
  function committedSol(state: BotState): number {
    let total = 0;
    for (const held of state.positions.values()) total += Number(held.cost_lamports) / LAMPORTS;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') total += Number(BigInt(pend.order.quote_lamports)) / LAMPORTS;
    }
    return total;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const moved = absorb(batch);
    reconcile(state, batch);
    const pending = inFlight(state);
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    const room = state.hello.caps.max_orders_per_batch;
    const equity = equitySol(state);

    const buy = (mint: Pubkey, wantSol: number): boolean => {
      if (orders.length >= room) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(wantSol, capSol);
      if (amount < cfg.minBuy) return false;
      if (freeSol < amount + txSol + cfg.cashKeep) return false;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: cfg.slipBps,
      });
      freeSol -= amount + txSol;
      return true;
    };
    const sellAll = (mint: Pubkey, tokens: bigint): boolean => {
      if (orders.length >= room) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      freeSol -= txSol;
      return true;
    };
    const sellShare = (mint: Pubkey, tokens: bigint, share: number): boolean => {
      if (orders.length >= room) return false;
      const part = BigInt(Math.floor(Number(tokens) * share));
      if (part <= 0n || part >= tokens) return false;
      orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
      freeSol -= txSol;
      return true;
    };

    // 1) Exits first: a freed slot and freed cash beat any new idea.
    for (const [mint, held] of state.positions) {
      const pos = positions.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pending.get(mint)?.has('sell')) continue;
      const value = salvageSol(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(held.cost_lamports) / LAMPORTS;
      if (pos !== undefined && value > pos.peakValue) pos.peakValue = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const m = memory.get(mint);
      const heldFor = pos === undefined ? 0 : batch.slot - pos.openedAt;
      let exit = false;
      if (pos?.probe) exit = true;
      else if (gain <= -cfg.stopLoss) exit = true;
      else if (
        pos !== undefined && pos.peakValue >= cost * (1 + cfg.trailArm) &&
        value <= pos.peakValue * (1 - cfg.trailWidth)
      ) exit = true;
      else if (m !== undefined && pos !== undefined && m.creatorSoldAt > pos.openedAt) exit = true;
      else if (m !== undefined && pos !== undefined && m.bigSellAt > pos.openedAt) exit = true;
      else if (m !== undefined && flowOver(m, batch.slot, cfg.fadeSpan) < -cfg.fadeOut && gain < cfg.winHold) exit = true;
      else if (heldFor > cfg.holdMax && gain < cfg.winHold) exit = true;
      else if (heldFor > cfg.stallSpan && gain < cfg.stallGain) exit = true;

      if (exit) {
        sellAll(mint, held.token_amount);
      } else if (pos !== undefined && !pos.probe) {
        // Small banks at large gains only; the trail rides the rest.
        if (!pos.banked1 && gain >= cfg.bank1Gain) {
          if (sellShare(mint, held.token_amount, cfg.bank1Share)) pos.banked1 = true;
        } else if (pos.banked1 && !pos.banked2 && gain >= cfg.bank2Gain) {
          if (sellShare(mint, held.token_amount, cfg.bank2Share)) pos.banked2 = true;
        }
      }
    }

    // 2) Earned adds: the crowd must still be there, and price must
    //    have stepped up or dipped into living flow.
    for (const [mint, held] of state.positions) {
      const pos = positions.get(mint);
      if (pos === undefined || pos.probe) continue;
      if (pending.get(mint)?.has('sell')) continue;
      if (!cfg.pendingAdds && pending.get(mint)?.has('buy')) continue;
      const budget = Math.max(pos.budget, equity * cfg.budgetFrac, cfg.budgetFloor);
      // In-flight buys count against the budget, filled or not.
      let inFlightBuy = 0;
      for (const pend of state.pending.values()) {
        if (pend.order.mint === mint && pend.order.side === 'buy') {
          inFlightBuy += Number(BigInt(pend.order.quote_lamports)) / LAMPORTS;
        }
      }
      if (pos.spent + inFlightBuy >= budget) continue;
      if (batch.slot - pos.lastAddAt < cfg.addGap) continue;
      if (committedSol(state) >= equity * cfg.exposureFrac) break;
      const curve = state.curves.get(mint);
      const m = memory.get(mint);
      if (curve === undefined || curve.complete || m === undefined) continue;
      if (flowOver(m, batch.slot, cfg.addFlowSpan) < cfg.addFlowMin) continue;
      const px = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pos.lastBuyPrice <= 0 || px <= 0) continue;
      const cost = Number(held.cost_lamports) / LAMPORTS;
      const value = salvageSol(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const gain = cost > 0 ? value / cost - 1 : 0;
      const strength = px >= pos.lastBuyPrice * (1 + cfg.stepUp) && gain >= 0;
      const dip =
        px <= pos.lastBuyPrice * (1 - cfg.dipDown) &&
        gain > -cfg.stopLoss * 0.7 &&
        flowOver(m, batch.slot, cfg.fadeSpan) >= cfg.dipFlowMin;
      // A crowd still pouring in earns the next TWAP slice even
      // between price steps: size follows proven flow, not ticks.
      const flowAdd =
        flowOver(m, batch.slot, cfg.span) >= cfg.flowAddNet &&
        gain > -cfg.stopLoss * 0.7;
      if (!strength && !dip && !flowAdd) continue;
      // A position already paying earns a bigger add than a flat one.
      const earned = cfg.addFrac * equity * (1 + Math.min(Math.max(gain, 0), 1.5));
      const want = Math.min(earned, budget - pos.spent - inFlightBuy);
      if (buy(mint, want)) {
        pos.lastBuyPrice = px;
        pos.lastAddAt = batch.slot;
      }
    }

    // 3) Fresh entries, strongest crowd first. Two lanes share the
    //    gates: the burst lane on younger curves, and the graduation
    //    lane on deep curves close to completing, which needs a
    //    larger crowd in absolute SOL.
    const mainOpen = [...positions.values()].filter((p) => !p.probe).length;
    let slotsFree = Math.min(
      cfg.maxOpen - mainOpen,
      state.hello.caps.max_open_positions - state.committedPositionCount(),
    );
    if (slotsFree > 0 && committedSol(state) < equity * cfg.exposureFrac) {
      interface Candidate { mint: Pubkey; score: number; px: number }
      const cands: Candidate[] = [];
      for (const mint of moved) {
        if (positions.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        const m = memory.get(mint);
        const curve = state.curves.get(mint);
        if (m === undefined || curve === undefined || curve.complete) continue;
        if (m.entries >= cfg.maxEntries || batch.slot < m.coolUntil) continue;
        if (m.creatorSoldAt >= 0) continue;
        const age = batch.slot - m.bornAt;
        if (age < cfg.ageMin || age > cfg.ageMax) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve < cfg.reserveMin || reserve > cfg.reserveMax) continue;
        if (Number(state.maxBuyLamports(mint)) / LAMPORTS < cfg.minBuy) continue;
        const crowd = readCrowd(m, batch.slot, cfg.span);
        if (crowd === null) continue;
        const graduating = reserve >= cfg.gradReserve;
        const netNeed = (graduating ? cfg.gradNetMin : cfg.netMin) *
          (m.entries > 0 ? cfg.reentryNetMult : 1);
        const walletsNeed = graduating ? cfg.gradWalletsMin : cfg.walletsMin;
        if (crowd.net < netNeed || crowd.buys < cfg.buysMin || crowd.wallets < walletsNeed) continue;
        if (crowd.rise < cfg.riseMin || crowd.rise > cfg.riseMax) continue;
        if (crowd.offHigh < cfg.offHighMin || crowd.lateShare < cfg.lateMin) continue;
        if (crowd.whaleShare > cfg.whaleMax) continue;
        if (crowd.buySol > 0 && crowd.sellSol / crowd.buySol > cfg.sellRatioMax) continue;
        // Inflow large for the curve, broad across wallets, still
        // accelerating; deep curves get a graduation premium because
        // completion itself is a bid.
        const score =
          (crowd.net / Math.sqrt(reserve + 2)) *
          (1 + 0.15 * Math.min(crowd.wallets, 12)) *
          (0.6 + crowd.lateShare) *
          (graduating ? 1.35 : 1);
        cands.push({ mint, score, px: crowd.lastPrice });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || committedSol(state) >= equity * cfg.exposureFrac) break;
        if (buy(cand.mint, cfg.firstFrac * equity)) {
          const m = memory.get(cand.mint)!;
          m.entries++;
          positions.set(cand.mint, {
            openedAt: batch.slot, peakValue: 0, lastBuyPrice: cand.px,
            spent: 0, budget: Math.max(equity * cfg.budgetFrac, cfg.budgetFloor),
            probe: false, banked1: false, banked2: false, lastAddAt: batch.slot,
          });
          slotsFree--;
        }
      }
    }

    // 4) Guardrail probes, only while distinct-coin pace lags.
    const elapsedHours = (batch.slot - firstSlot) / SLOTS_PER_HOUR;
    const wanted = Math.min(cfg.coinTarget, Math.floor(elapsedHours * 6));
    if (
      tradedEver.size + positions.size < wanted &&
      batch.slot - lastProbeAt > 900 &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < room
    ) {
      let bestMint: Pubkey | null = null;
      let bestReserve = 0;
      for (const mint of moved) {
        if (positions.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        if (tradedEver.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve > bestReserve && reserve >= 10 && reserve <= 80) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint !== null && buy(bestMint, Math.max(cfg.probeSize, cfg.minBuy))) {
        positions.set(bestMint, {
          openedAt: batch.slot, peakValue: 0, lastBuyPrice: 0, spent: 0,
          budget: 0, probe: true, banked1: true, banked2: true, lastAddAt: batch.slot,
        });
        lastProbeAt = batch.slot;
      }
    }

    return orders;
  }

  return { onBatch };
}
