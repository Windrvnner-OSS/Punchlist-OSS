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
import { stoppedFailure } from './stopped';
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
  othersIn(dealId: string, round: RoundState, ob: Observer): boolean;
  /** stops watching the deal's round, only while `st` is still this PC's part in it */
  stopWatch(dealId: string, st: S): void;
  /** this PC's part in each deal's round now, by deal */
  parts: ReadonlyMap<string, S>;
  me: string;
  /** the host's stop: a check it stopped never leaves its round */
  host: AbortSignal | undefined;
  /** what a check that could not finish says */
  couldNot: string;
  /** runs a change of the deal's membership one at a time with every other change of it (a join, a tick, a leave) */
  exclusive<R>(dealId: string, go: () => Promise<R>): Promise<R>;
}

/** How a check runs once it has its round: how it has ended already, its share, then its wait for the round. */
export interface CheckRun<T> {
  ended(): Result<T> | undefined;
  share(): Promise<{ failed: unknown } | undefined>;
  wait(): Promise<Result<T>>;
}

/** A share that failed for a reason of its own; `withStop`: the caller's stop had fired by the time it failed. */
interface ShareFailed {
  failed: unknown;
  withStop: boolean;
}

/** Runs the check's share and its wait, unless it has ended already; with any failure of the share. */
async function shareThenWait<T>(
  run: CheckRun<T>, kept: { share?: ShareFailed },
): Promise<{ result: Result<T>; share?: ShareFailed }> {
  const ended = run.ended();
  if (ended) return { result: ended };
  const failed = await run.share();
  kept.share = failed && { failed: failed.failed, withStop: !!currentStopSignal()?.aborted };
  return { result: await run.wait(), share: kept.share };
}

/**
 * Runs a check in the round `part` is this PC's part in, and leaves the round once its caller stops it (#2009). A
 * check that left its round returns what its failed share said, since no retry of the share is left to keep it.
 */
export async function runLeaving<S extends RoundPart, T>(
  port: LeavePort<S>, dealId: string, part: S | undefined, run: CheckRun<T>,
): Promise<Result<T>> {
  const { result, share } = await waitingLeaves(port, dealId, part, run);
  if (part) await leavingKeepsShare(() => leaveStoppedRound(port, dealId, part), share);
  return failedOnLeave(part, share, port.couldNot) ?? result;
}

/**
 * Runs the check's share and wait; when they throw, the stopped check still leaves, and the throw is kept with the
 * failed share's (if any) and a failed leave's.
 */
async function waitingLeaves<S extends RoundPart, T>(
  port: LeavePort<S>, dealId: string, part: S | undefined, run: CheckRun<T>,
) {
  const kept: { share?: ShareFailed } = {};
  try {
    return await shareThenWait(run, kept);
  } catch (error) {
    if (!part) throw error;
    const notes: string[] = [];
    if (kept.share) notes.push(`the check's share had failed: ${causeOf(kept.share.failed)}`);
    try {
      await leaveStoppedRound(port, dealId, part);
    } catch (leaveError) {
      notes.push(`the leave also failed: ${causeOf(leaveError)}`);
    }
    if (!notes.length) throw error;
    throw new Error(`${causeOf(error)} (${notes.join('; ')})`, { cause: error });
  }
}

/** Runs a leave; a failure of its writes keeps the check's own failed share beside it, so neither is lost. */
async function leavingKeepsShare(leave: () => Promise<void>, share: ShareFailed | undefined): Promise<void> {
  try {
    await leave();
  } catch (error) {
    if (!share) throw error;
    throw new Error(`${causeOf(error)} (the check's share had failed: ${causeOf(share.failed)})`, { cause: error });
  }
}

/** Carries what a leave needs to know from a part merged into another round on to the part in the kept round. */
export function carryLeave(st: RoundPart, next: RoundPart, followsMerge: boolean): void {
  next.began = st.began;
  // a join that does not just follow the merge is another caller on this PC joining the kept round
  next.shared = st.shared || !followsMerge;
  // a leave under way follows a merge into another round, which its watcher completes; a fresh membership (another
  // check joined while this one left) starts not left
  if (next.round !== st.round && followsMerge) next.left = st.left;
}

/** Stops watching a deal's round: its part's timer and the part go; with `only`, only while that is still the part. */
export function stopWatching<S extends { timer: ReturnType<typeof setInterval> | null }>(
  parts: Map<string, S>, dealId: string, only?: S,
): void {
  const st = parts.get(dealId);
  if (only && st !== only) return;
  if (st?.timer) clearInterval(st.timer);
  parts.delete(dealId);
}

/** Marks this PC's part in round `roundId` as begun by its check: a check's own `begin` made the round. */
export function markBegan(st: RoundPart | undefined, roundId: string): void {
  if (st && st.round === roundId) st.began = true;
}

/**
 * Whether a join of round `roundId` finds this PC's part already in it and adds nothing new: the part is in the round
 * and has not left, or the join only follows a merge (`merged`) into the round the part is already in, which keeps a
 * left mark rather than replacing the part with a fresh membership.
 */
export function holdsRound(st: RoundPart | undefined, roundId: string, merged: boolean): boolean {
  return !!st && st.round === roundId && (!st.left || merged);
}

/**
 * Marks this PC's part as shared: another user on this PC joined the round it is in. A join that only follows a merge
 * into the kept round (`merged`) is this PC's own and adds no user.
 */
export function markShared(st: RoundPart, merged: boolean): void {
  if (!merged) st.shared = true;
}

/** The part a batch's or a check's part now counts for, through any merges since. */
export function latestOf<S extends RoundPart>(st: S): S {
  let at: RoundPart = st;
  while (at.merged) at = at.merged.st;
  return at as S;
}

/** Whether any part from `st` through its merges and replacements was left: the check left its round. */
function leftAlong(st: RoundPart): boolean {
  for (let at: RoundPart | undefined = st; at; at = at.merged?.st) if (at.left) return true;
  return false;
}

/** Whether a stopped check may leave this part's round: it began the round, and nobody else on this PC is in it. */
export const mayLeave = (st: RoundPart): boolean => st.began && !st.shared;

/** Whether the request this code serves was stopped by its caller, not by the host (`host`, the host's stop). */
export const stoppedByCaller = (host: AbortSignal | undefined): boolean =>
  !!currentStopSignal()?.aborted && !host?.aborted;

/**
 * Leaves the round a check began once its caller stopped it: the `left` line, `abandoned` when no other PC is live in
 * the round, then stops watching it. A part that another join, or the backend's close, has since replaced is left
 * alone, so a new membership is never deleted or written off.
 */
export async function leaveStoppedRound<S extends RoundPart>(port: LeavePort<S>, dealId: string, st: S): Promise<void> {
  const at = latestOf(st);
  if (!stoppedByCaller(port.host) || !mayLeave(at) || port.parts.get(dealId) !== at) return;
  at.left = true;   // at once, so no batch starts after the stop; the rest waits for its turn among the changes
  await port.exclusive(dealId, async () => {
    if (port.parts.get(dealId) !== at) return;
    const { v: roundView } = await port.look(dealId);
    const round = roundView.rounds.get(at.round);
    if (round && !round.end) await leaveRound(port, dealId, round, at);
    // a merge the log records is followed by the watcher, which carries the left mark to the kept round
    else if (round?.end?.kind !== 'merged') port.stopWatch(dealId, at);
  });
}

/**
 * This PC, whose part `st` is marked left, leaves the open round `round`: the `left` line, `abandoned` when no other
 * PC is live in the round to finish it, then it stops watching the round. The round's watcher does the same when it
 * sees the part left first. A join that took this PC's place has taken the round up again: nothing is written for the
 * left part once it has, so the round is not written off under the join.
 */
export async function leaveRound<S extends RoundPart>(
  port: LeavePort<S>, dealId: string, round: RoundState, st: S,
): Promise<void> {
  if (port.parts.get(dealId) !== st) return;
  await port.say(dealId, { left: { round: round.def.id, pc: port.me } });
  // look again: a PC that joined while `left` was written keeps the round
  const { v: roundView, ob: fresh } = await port.look(dealId);
  const now = roundView.rounds.get(round.def.id);
  const open = !!now && !now.end && port.parts.get(dealId) === st;
  if (open && !port.othersIn(dealId, now, fresh)) await port.say(dealId, { abandoned: { round: round.def.id } });
  // a merge recorded meanwhile is followed by the watcher, which carries the left mark to the kept round
  if (now?.end?.kind !== 'merged') port.stopWatch(dealId, st);
}

/**
 * The result of a check that left its round while its share had failed for a reason of its own (#2009). A failure
 * that landed as the stop fired (the stop had fired by the time the share failed) is the check's failure, with what
 * it said. A failure from before the stop, which the check had gone on waiting past, is kept as the cause of the
 * stop's own result. Else nothing.
 */
export function failedOnLeave(
  st: RoundPart | undefined, share: ShareFailed | undefined, couldNot: string,
): Result<never> | undefined {
  if (!st || !share || !leftAlong(st)) return undefined;
  const cause = causeOf(share.failed);
  if (share.withStop) return fail({ kind: 'failed', message: couldNot, cause });
  return stoppedFailure(currentStopSignal()?.reason, cause);
}
