// Six-Hour Tail — built for net PnL, not for smoothness.
//
// This sprint pays only the top places and only above holding cash, so a
// small steady loss is worth the same as a large one: nothing. The bot
// therefore trades only where the dev window showed the smallest fee
// bleed: selective fresh launches, exited fast. It buys only launches that
// still look honest in their first slots (creator bought at most 1 SOL, at
// most one other wallet in, creator has not sold, buys outweigh sells, at
// least 2 SOL of real reserve so the 1% order cap allows a meaningful buy,
// price not yet run away), then banks +5%, cuts at -3%, trails from +3%,
// and force-closes after 10 slots — on the dev window that profile lost
// far less than every pilot and every wider-exit variant tried. One entry per
// mint, at most five open positions, every position force-closed after a
// bounded hold so capital keeps rotating into new launches and the
// 20-coin round-trip guardrail is met many times over.
//
// Deterministic: a pure function of the batch stream — no clock, no
// randomness, no network, no files. Two executions on the same hello and
// batches produce byte-identical orders.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';
import { shouldExit } from './risk.ts';

export interface Params {
  stakeLamports: bigint;
  minBuyLamports: bigint;
  launchMaxAge: number;
  launchMinRq: bigint;
  launchMaxDevBuy: bigint;
  launchMaxBuyers: number;
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHoldSlots: number;
  maxNewPerBatch: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 500_000_000n,
  minBuyLamports: 10_000_000n,
  launchMaxAge: 3,
  launchMinRq: 2_000_000_000n,
  launchMaxDevBuy: 1_000_000_000n,
  launchMaxBuyers: 1,
  tpBps: 500,
  slBps: 300,
  trailArmBps: 300,
  trailBps: 200,
  maxHoldSlots: 10,
  maxNewPerBatch: 2,
  buySlippageBps: 5000,
  sellSlippageBps: 10000,
};

const CURVE_FEE_BPS = 125n;

interface Coin {
  mint: Pubkey;
  created: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  sold: bigint;
  complete: boolean;
  launchTried: boolean;
}

interface Held {
  opened: number;
  peak: bigint;
  txPaid: bigint;
}

/** What selling `tokens` into (vq, vt) returns after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, created: -1, creator: '', vq0: 0n, vt0: 1n,
        devBuy: 0n, devSold: false, buyers: new Set(),
        bought: 0n, sold: 0n, complete: false, launchTried: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const hasPending = (state: BotState, mint: Pubkey, side: string): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      const seen = new Set<Pubkey>();
      const touch = (m: Pubkey) => {
        if (!seen.has(m)) { seen.add(m); touched.push(m); }
      };

      for (const e of batch.events) {
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.created = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const sol = BigInt(e.sol_amount);
          if (e.is_buy) {
            c.bought += sol;
            if (e.user === c.creator) {
              if (e.slot === c.created) c.devBuy += sol;
            } else {
              c.buyers.add(e.user);
            }
          } else if (e.user === c.creator) {
            c.devSold = true;
          } else {
            c.sold += sol;
          }
        } else {
          c.complete = true;
        }
        touch(e.mint);
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      }
      for (const m of [...selling]) if (!hasPending(state, m, 'sell')) selling.delete(m);
      for (const m of [...held.keys()]) {
        if (!state.positions.has(m) && !selling.has(m) && !hasPending(state, m, 'buy')) held.delete(m);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const mk of batch.marks) {
        marks.set(mk.mint, { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves) });
      }
      const reservesOf = (mint: Pubkey) => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // Exits first: cut losers, bank the tail, never sit through a dev dump.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || hasPending(state, mint, 'sell')) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { opened: slot, peak: 0n, txPaid: tx };
          held.set(mint, h);
        }
        const res = reservesOf(mint);
        if (res === null) continue;
        const value = sellValue(pos.token_amount, res.vq, res.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.peak) h.peak = value;
        const exit = shouldExit(
          {
            value,
            basis,
            peak: h.peak,
            ageSlots: slot - h.opened,
            devSold: c !== undefined && c.devSold,
          },
          {
            takeProfitBps: p.tpBps,
            stopLossBps: p.slBps,
            trailArmBps: p.trailArmBps,
            trailGiveBackBps: p.trailBps,
            maxHoldSlots: p.maxHoldSlots,
          },
        );
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        selling.add(mint);
      }

      // Entries: fresh, honest-looking launches only, decided within 3 slots.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      let entered = 0;
      for (const mint of touched) {
        if (orders.length >= cap || entered >= p.maxNewPerBatch) break;
        if (open >= state.hello.caps.max_open_positions) break;
        const c = coins.get(mint)!;
        if (c.complete || c.created < 0 || c.launchTried) continue;
        if (state.positions.has(mint) || selling.has(mint) || hasPending(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (slot - c.created > p.launchMaxAge) { c.launchTried = true; continue; }
        if (c.devSold || c.devBuy > p.launchMaxDevBuy || c.buyers.size > p.launchMaxBuyers) {
          c.launchTried = true;
          continue;
        }
        if (curve.real_quote_reserves < p.launchMinRq) continue;
        if (c.bought < c.sold) continue;
        if (curve.virtual_token_reserves <= 0n || c.vq0 <= 0n) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const runup = (price * Number(c.vt0)) / Number(c.vq0);
        if (runup < 0.7 || runup > 1.5) continue;
        const maxBuy = state.maxBuyLamports(mint);
        const amount = p.stakeLamports < maxBuy ? p.stakeLamports : maxBuy;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        c.launchTried = true;
        free -= amount + tx;
        open += 1;
        entered += 1;
        held.set(mint, { opened: slot, peak: 0n, txPaid: 0n });
      }
      return orders;
    },
  };
}
