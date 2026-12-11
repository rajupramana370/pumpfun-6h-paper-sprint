// Exit arithmetic for Six-Hour Tail, kept apart from the launch filter so
// the numbers that decide a sell can be read on their own.
//
// Every comparison is done in basis points against the position's full
// cost basis (curve cost plus the transaction fees already paid), because
// on these thin curves the fees are the same order of magnitude as the
// edge: a "+5%" that ignores fees is not +5% at all.

import { BPS } from './vendor/makefun-bot.ts';

export interface ExitRules {
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailGiveBackBps: number;
  maxHoldSlots: number;
}

export interface PositionView {
  /** Liquidation value right now, net of the sell transaction fee. */
  value: bigint;
  /** Curve cost plus transaction fees paid so far. */
  basis: bigint;
  /** Highest liquidation value seen since entry. */
  peak: bigint;
  /** Slots since the buy was decided. */
  ageSlots: number;
  /** The creator has sold into their own curve. */
  devSold: boolean;
}

/** True when `value` is at least `bps` above `basis`. */
function atLeastAbove(value: bigint, basis: bigint, bps: number): boolean {
  return value * BPS >= basis * (BPS + BigInt(bps));
}

/** True when `value` is at least `bps` below `basis`. */
function atLeastBelow(value: bigint, basis: bigint, bps: number): boolean {
  return value * BPS <= basis * (BPS - BigInt(bps));
}

/**
 * Decide whether an open position closes on this batch.
 *
 * Order matters only for readability: any single trigger closes the whole
 * position. There is no partial exit — on a bonding curve this thin, a
 * second sell order mostly pays a second transaction fee to move the
 * price against itself.
 */
export function shouldExit(pos: PositionView, rules: ExitRules): boolean {
  if (pos.devSold) return true;
  if (pos.ageSlots >= rules.maxHoldSlots) return true;
  if (pos.basis <= 0n) return false;
  if (atLeastAbove(pos.value, pos.basis, rules.takeProfitBps)) return true;
  if (atLeastBelow(pos.value, pos.basis, rules.stopLossBps)) return true;
  const trailArmed = atLeastAbove(pos.peak, pos.basis, rules.trailArmBps);
  const gaveBack = atLeastBelow(pos.value, pos.peak, rules.trailGiveBackBps);
  return trailArmed && gaveBack;
}
