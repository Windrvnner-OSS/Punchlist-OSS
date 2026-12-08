/**
 * A caller's stop ends the check round its command began (#2009). When the request of a check that began its round
 * is stopped by its caller (not by the host), this PC leaves the round: it marks its part left, writes the `left`
 * line, writes the round off as `abandoned` when no other PC is live in it, and stops watching it. A round the check
 * only joined, a round another user on this PC joined (the first pass, a takeover, the detached poll check), and any
 * round on a host stop are never left here: a host stop leaves rounds resumable (`close()` in ai.ts).
 */
import { currentStopSignal } from './signInToken';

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
