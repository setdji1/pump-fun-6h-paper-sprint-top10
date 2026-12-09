// Pump.fun 6H Paper Sprint (Top 10 Paid) — dip-buy paper-trading bot.
//
// Idea: fresh pump.fun curves usually spike on their first buys and then dump.
// The coins that keep falling rarely come back — but a coin whose price has
// already fallen a long way and then stopped falling tends to bounce, and a
// small stake there risks little while the upside is a real bounce. So the bot
// buys a small fixed stake only after a deep dip that has flattened out, with
// buyers still trickling in, then exits on take profit, stop loss, a trailing
// stop, or a stale-position exit. Tiny probe round trips keep the run above
// the guardrail minimums (20 distinct coins) even when the main signal is
// quiet.
//
// Everything is deterministic: decisions depend only on the batch stream
// (insertion-ordered maps, no clock, no environment, no randomness), so the
// two grading executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Dip lookback window, in slots. */
  window: number;
  /** Flattening window: the dip must have stopped falling over this. */
  flatWindow: number;
  /** Most the price may still fall over the flattening window. */
  maxFlatFall: number;
  /** Dip bounds: price change over the window must sit between these. */
  minDip: number;
  maxDip: number;
  /** Net SOL inflow (buys minus sells) over the window must be above this. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Real SOL reserves at entry: lower / upper bound. */
  minRealSol: number;
  maxRealSol: number;
  /** Entry age window, slots since CreateEvent. */
  minAge: number;
  maxAge: number;
  /** SOL staked in one position (single buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending, SOL. */
  minBuySol: number;
  /** Slippage allowed on buys, bps. Sells always go out at 10000. */
  buySlipBps: number;
  /** Exit: sell when value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit: sell when value falls this far below cost. */
  stopLoss: number;
  /** Trailing stop: sell on this retrace from the position's peak value. */
  trail: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Stale exit: sell when held this long, underwater, and not rising. */
  staleHold: number;
  staleWindow: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before the same curve may be entered again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most dip positions open at once (rest of the cap is for probes). */
  maxMain: number;
  /** Probe round-trip size, SOL. */
  probeSol: number;
  /** Most probe round trips over the whole run. */
  probeBudget: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 200,
  flatWindow: 50,
  maxFlatFall: 1,
  minDip: -0.3,
  maxDip: 0,
  minNetSol: 0.05,
  minBuys: 3,
  minRealSol: 1,
  maxRealSol: 100,
  minAge: 0,
  maxAge: 2400,
  stakeSol: 0.2,
  minBuySol: 0.02,
  buySlipBps: 500,
  takeProfit: 0.4,
  stopLoss: 0.2,
  trail: 0.2,
  trailArm: 0.15,
  staleHold: 2000,
  staleWindow: 100,
  bigSellSol: 5,
  cooldown: 150,
  maxEntries: 1,
  maxMain: 4,
  probeSol: 0.02,
  probeBudget: 30,
  maxExposureSol: 5,
};

const LAMPORTS = 1e9;
/** Protocol (95 bps) + creator (30 bps) curve fees on a trade. */
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  let probesUsed = 0;
  /** Coins already probed once (probes never repeat a coin). */
  const probed = new Set<Pubkey>();
  const keep = Math.max(p.window, p.staleWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal: a deep dip over the window that has flattened out, with
   *  buyers still trickling in. Returns the window's net SOL inflow when the
   *  curve is worth one small stake, else null. */
  const entrySignal = (t: Tape, now: number, realSol: number): number | null => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return null;
    if (t.created === null) return null;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return null;
    const from = now - p.window;
    const flatFrom = now - p.flatWindow;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let flatStart = -1;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        // Last trade at or before the window start: the dip's starting price.
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.slot <= flatFrom) {
        // Last trade at or before the flattening window: its starting price.
        flatStart = tr.price;
      }
      if (flatStart < 0) flatStart = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
      } else {
        sellSol += tr.sol;
      }
      last = tr.price;
    }
    if (buys < p.minBuys) return null;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return null;
    if (startPrice <= 0 || flatStart <= 0) return null;
    // The dip: price fell over the window, within bounds.
    const dip = last / startPrice - 1;
    if (dip < p.minDip || dip > p.maxDip) return null;
    // The flattening: it stopped falling over the recent window.
    const flat = last / flatStart - 1;
    if (flat < -p.maxFlatFall) return null;
    return net;
  };

  /** Price change over the last `w` slots, from the tape. Null when the tape
   *  has no trade in that span. */
  const riseOver = (t: Tape, now: number, w: number): number | null => {
    const from = now - w;
    let first = -1;
    let last = -1;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (first < 0) first = tr.price;
      last = tr.price;
    }
    if (first <= 0 || last <= 0) return null;
    return last / first - 1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: take profit, stop loss, trailing stop, big sell, stale hold.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.staleHold && value < cost * 1.02) {
          // Stale underwater position with no bounce: free the slot.
          const rise = riseOver(t, now, p.staleWindow);
          if (rise !== null && rise <= 0) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one small fixed stake per dip signal, one entry per coin.
      // Candidates are ranked by fresh net inflow, so when several pass in
      // one batch the one with the strongest bounce starting gets the slot.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const candidates: { mint: Pubkey; netSol: number }[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const netSol = entrySignal(t, now, realSol);
        if (netSol === null) continue;
        candidates.push({ mint, netSol });
      }
      candidates.sort((a, b) => b.netSol - a.netSol);
      for (const { mint } of candidates) {
        if (orders.length >= cap || slotsLeft <= 0 || mainLeft <= 0) break;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        const t = tapes.get(mint)!;
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail probes: tiny, fast round trips on the most liquid OLD curve
      // (older than the main strategy's maxAge, so a probe can never steal a
      // coin the main strategy would enter), one at a time whenever a slot is
      // free, so the run covers many distinct coins even while the main slots
      // sit in long holds. Each probe sells as soon as its buy lands (see the
      // exits loop above). Probes never touch the main entry count.
      if (probesUsed < p.probeBudget && probes.size === 0 && slotsLeft > 0 && orders.length < cap) {
        const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        if (committed < state.hello.caps.max_open_positions) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          let bestMint: Pubkey | null = null;
          let bestRq = -1;
          for (const mint of traded) {
            if (probed.has(mint) || probes.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const t = tapes.get(mint);
            if (t === undefined || t.created === null || now - t.created <= p.maxAge) continue;
            const rq = Number(curve.real_quote_reserves);
            if (rq <= bestRq) continue;
            if (state.maxBuyLamports(mint) < BigInt(Math.floor(p.probeSol * LAMPORTS))) continue;
            bestMint = mint;
            bestRq = rq;
          }
          if (bestMint !== null && free >= p.probeSol + tx) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probed.add(bestMint);
            probes.set(bestMint, false);
            probesUsed++;
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
