/**
 * A caller's stop ends the check round its command began (#2009). When the request of a check that began its round
 * is stopped by its caller (not by the host), this PC leaves the round: it marks its part left, writes the `left`
 * line, writes the round off as `abandoned` when no other PC is live in it, and stops watching it. A round the check
 * only joined, a round another user on this PC joined (the first pass, a takeover, the detached poll check), and any
 * round on a host stop are never left here: a host stop leaves rounds resumable (`close()` in ai.ts).
 */
import { fail, type Result } from '../domain/result';
import { causeOf } from './aiFailure';
import { currentStopSignal } from './signInToken';
import type { Observer, RLine, RoundState, View } from './rounds';

/** This PC's part in a deal's round (ai.ts `Mine`), as far as a leave needs it. */
export interface RoundPart {
  round: string;
  left: boolean;
  /** this PC's check began the round (its own `begin`), carried across a merge into another round */
  began: boolean;
  /** another user on this PC joined the same round while this part was in it */
  shared: boolean;
  merged?: { st: RoundPart };
}

/** What leaving a round needs from the round machinery. */
export interface LeavePort<S extends RoundPart> {
  look(dealId: string): Promise<{ v: View; ob: Observer }>;
  say(dealId: string, line: Pick<RLine, 'left'> | Pick<RLine, 'abandoned'>): Promise<unknown>;
  /** whether another PC is live in the round */
  othersIn(dealId: string, R: RoundState, ob: Observer): boolean;
  /** stops watching the deal's round, only while `st` is still this PC's part in it */
  stopWatch(dealId: string, st: S): void;
  /** this PC's part in the deal's round now */
  current(dealId: string): S | undefined;
  me: string;
}

/** Marks this PC's part in round `roundId` as begun by its check: a check's own `begin` made the round. */
export function markBegan(st: RoundPart | undefined, roundId: string): void {
  if (st && st.round === roundId) st.began = true;
}

/** The part a batch's or a check's part now counts for, through any merges since. */
export function latestOf<S extends RoundPart>(st: S): S {
  let at: RoundPart = st;
  while (at.merged) at = at.merged.st;
  return at as S;
}

/** Whether a stopped check may leave this part's round: it began the round, and nobody else on this PC is in it. */
export const mayLeave = (st: RoundPart): boolean => st.began && !st.shared;

/** Whether the request this code serves was stopped by its caller, not by the host (`host`, the host's stop). */
export const stoppedByCaller = (host: AbortSignal | undefined): boolean =>
  !!currentStopSignal()?.aborted && !host?.aborted;

/**
 * Called in the share's turn in the deal's lane, before the turn is let go: a share its caller stopped leaves at once,
 * so the round's watcher, waiting for the lane, starts no paid share in between.
 */
export function leaveIfStopped(st: RoundPart, host: AbortSignal | undefined): void {
  const at = latestOf(st);
  if (stoppedByCaller(host) && mayLeave(at)) at.left = true;
}

/**
 * Leaves the round a check began once its caller stopped it: the `left` line, `abandoned` when no other PC is live in
 * the round, then stops watching it. A part that another join, or the backend's close, has since replaced is left
 * alone, so a new membership is never deleted or written off.
 */
export async function leaveStoppedRound<S extends RoundPart>(
  port: LeavePort<S>, dealId: string, st: S, host: AbortSignal | undefined,
): Promise<void> {
  const at = latestOf(st);
  if (!stoppedByCaller(host) || !mayLeave(at) || port.current(dealId) !== at) return;
  at.left = true;
  const { v, ob } = await port.look(dealId);
  const R = v.rounds.get(at.round);
  if (R && !R.end) await leaveRound(port, dealId, R, ob, at);
  else port.stopWatch(dealId, at);
}

/**
 * This PC, whose part `st` is marked left, leaves the open round `R`: the `left` line, `abandoned` when no other PC is
 * live in the round to finish it, then it stops watching the round. The round's watcher does the same when it sees
 * the part left first. A join that took this PC's place has taken the round up again: nothing is written for the
 * left part once it has, so the round is not written off under the join.
 */
export async function leaveRound<S extends RoundPart>(
  port: LeavePort<S>, dealId: string, R: RoundState, ob: Observer, st: S,
): Promise<void> {
  if (port.current(dealId) !== st) return;
  await port.say(dealId, { left: { round: R.def.id, pc: port.me } });
  const stillMine = port.current(dealId) === st;
  if (stillMine && !port.othersIn(dealId, R, ob)) await port.say(dealId, { abandoned: { round: R.def.id } });
  port.stopWatch(dealId, st);
}

/**
 * The result of a check that left its round while its share failed for a reason of its own, landing as the stop
 * fired: the failure, with what it said, since no retry of the share is left to keep it (#2009). Else nothing.
 */
export function failedOnLeave(
  st: RoundPart | undefined, share: { failed: unknown } | undefined, couldNot: string,
): Result<never> | undefined {
  if (!st || !share || !latestOf(st).left) return undefined;
  return fail({ kind: 'failed', message: couldNot, cause: causeOf(share.failed) });
}
