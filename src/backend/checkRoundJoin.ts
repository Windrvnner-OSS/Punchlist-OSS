/**
 * How a person's check finds its round and works its share (see `checkOnce` in ai.ts). It joins the open round that
 * serves it or begins one; behind a round of another kind it writes `wanted` and waits, and the deal shows whom it
 * waits for. #2009: a stop ends the wait and the turn it waits for in the deal's lane (`stoppableTurn`), and the deal
 * no longer shows this PC waiting. What it needs from the round machinery comes in as a `CheckRoundPort`.
 */
import { ulid } from 'ulid';
import { fail, ok, type Result } from '../domain/result';
import { failure } from './aiFailure';
import { stoppableTurn } from './laneTurn';
import { sleepUnlessStopped } from './sleep';
import { currentStopSignal } from './signInToken';
import { stopCut } from './stopCut';
import { isStopCut, stoppedNow, untilStopped } from './stopped';
import { serves, type Observer, type RLine, type RoundKind, type RoundState, type View } from './rounds';

/** the check context read when the check started, and how many lines the deal's log had then */
type Given<X> = { x: X; n: number };
type Opening = View['openings'] extends Map<string, infer O> ? O : never;

/** What finding a check's round needs from the round machinery. `X`: the deal's check context; `S`: this PC's part. */
export interface CheckRoundPort<X, S> {
  /** the deal's round log, as this PC sees it now */
  look(dealId: string): Promise<{ v: View; ob: Observer }>;
  /** writes off the rounds and openings nobody is working, unless `spare` keeps one for this PC to take over */
  buryDead(dealId: string, v: View, ob: Observer, spare?: (R: RoundState) => boolean): Promise<void>;
  /** the deal's open round: the one this PC is in, else the oldest; a PC never moves between open rounds (#2009) */
  ownOpenRound(dealId: string, v: View): RoundState | undefined;
  /** whether every document the round was set up on is still on the deal */
  holds(dealId: string, R: RoundState): boolean;
  liveOpening(v: View): [string, Opening] | undefined;
  join(dealId: string, R: RoundState): Promise<void>;
  begin(
    dealId: string, kind: RoundKind, given?: Given<X>, chosen?: string[],
  ): Promise<{ round?: string; empty?: true }>;
  /** runs work in its turn in the deal's lane */
  inLane<R>(dealId: string, go: () => Promise<R>): Promise<R>;
  share(dealId: string, roundId: string): Promise<unknown>;
  /** this PC's part in the deal's round */
  mineOf(dealId: string): S;
  failedShare(dealId: string, st: S, e: unknown): Promise<void>;
  /** keeps work that outlives its caller's wait in the backend's drain */
  track(work: Promise<unknown>): void;
  say(dealId: string, line: { wanted: NonNullable<RLine['wanted']> } | { unwanted: { id: string } }): Promise<unknown>;
  /** this PC's id, and the label and person it shows */
  me: string;
  whoAmI(): { label?: string; who?: string };
  /** shows the deal waiting behind another PC's round, run by `by` */
  waitFor(dealId: string, by: { who?: string; label?: string }): void;
  /** the deal no longer shows this PC waiting */
  waitDone(dealId: string): void;
  /** how long one wait behind another round is */
  poll: number;
  /** how the check ends now: its request stopped, or the backend is closing; nothing to go on */
  endedNow(): Result<never> | undefined;
  /** whether this PC has been out of touch with the shared folder too long */
  outTooLong(): boolean;
  /** keeps a note of a check wanted while out of touch, told once back in touch */
  keepNote(dealId: string, n: { wanted: string; kind: RoundKind }): void;
  messages: { notStarted: string; couldNot: string; nothingToCheck(kind: RoundKind): string };
}

/** A port as finding the round uses it, whatever this PC's part in the round is. */
type AnyRoundPort<X = unknown> = CheckRoundPort<X, unknown>;

/** What a check looking for its round carries from look to look: the `wanted` it wrote, and its first look. */
type Looking<X> = {
  dealId: string; kind: RoundKind; given: Given<X>; chosen?: string[]; want?: string; first: boolean;
};

/** The round this check joins: the open round that serves it, or one it begins. */
export async function roundFor<X>(
  port: AnyRoundPort<X>, dealId: string, kind: RoundKind, given: Given<X>, chosen?: string[],
): Promise<Result<string>> {
  const looking: Looking<X> = { dealId, kind, given, chosen, first: true };
  try {
    return await joinOrBegin(port, looking);
  } finally {
    port.waitDone(dealId);
    await withdrawIfStopped(port, looking);
  }
}
/**
 * #2009: a check that was stopped while it waited behind another round withdraws the check it asked for, so no PC
 * runs it later. A failed write ends the check with its own error, as any failed write of a round does.
 */
async function withdrawIfStopped<X>(port: AnyRoundPort<X>, looking: Looking<X>) {
  if (!looking.want || !currentStopSignal()?.aborted) return;
  await port.say(looking.dealId, { unwanted: { id: looking.want } });
}
async function joinOrBegin<X>(port: AnyRoundPort<X>, looking: Looking<X>): Promise<Result<string>> {
  for (;;) {
    const found = await lookOnce(port, looking);
    if (found) return found;
  }
}
/** One look for the round: the round's id, how the check ended, or nothing to look again. */
async function lookOnce<X>(port: AnyRoundPort<X>, looking: Looking<X>): Promise<Result<string> | undefined> {
  const { dealId, kind, chosen } = looking;
  const ended = endedWaiting(port, dealId, kind, looking.want);
  if (ended) return ended;
  const { v, R } = await openRound(port, dealId, kind);
  if (R && serves(R.def.kind, kind)) return joinRound(port, dealId, R);
  if (R || port.liveOpening(v)) {
    looking.want = await waitBehind(port, dealId, kind, R, v, looking.want);
    return undefined;
  }
  port.waitDone(dealId);
  const begun = await beginInTurn(port, dealId, kind, looking.first ? looking.given : undefined, chosen);
  looking.first = false;
  if (!begun.ok) return begun;
  // nothing when it joined another PC's round of the same kind instead: look again
  return begun.value ? ok(begun.value) : undefined;
}
/**
 * Begins a round in this check's turn in the deal's lane: its id, nothing when it joins another PC's round of
 * the same kind instead, or how it ended. A turn the stop took before it came ends as the stop (`stoppableTurn`).
 */
async function beginInTurn<X>(
  port: AnyRoundPort<X>, dealId: string, kind: RoundKind, given: Given<X> | undefined, chosen?: string[],
): Promise<Result<string | undefined>> {
  let b: Awaited<ReturnType<AnyRoundPort<X>['begin']>>;
  try {
    b = await stoppableTurn((go) => port.inLane(dealId, go), async () => port.begin(dealId, kind, given, chosen));
  } catch (e) {
    return (isStopCut(e) ? stoppedNow() : undefined) ?? failure(e, port.messages.couldNot);
  }
  if (b.round) return ok(b.round);
  // with no piece at all, there is nothing to do
  if (b.empty) return fail({ kind: 'rejected', message: port.messages.nothingToCheck(kind) });
  return ok(undefined);
}
/** The deal's open round, once a left round that does what was asked is finished rather than paid for again. */
async function openRound(port: AnyRoundPort, dealId: string, kind: RoundKind): Promise<{ v: View; R?: RoundState }> {
  const { v, ob } = await port.look(dealId);
  await port.buryDead(dealId, v, ob, (R) => serves(R.def.kind, kind) && port.holds(dealId, R));
  return { v, R: port.ownOpenRound(dealId, v) };
}
/** Joins the open round that serves this check: its id. */
async function joinRound(port: AnyRoundPort, dealId: string, R: RoundState): Promise<Result<string>> {
  port.waitDone(dealId);
  await port.join(dealId, R);
  return ok(R.def.id);
}
/** How a check that looks for its round ends before it looks again: stopped, closing, or out of touch too long. */
function endedWaiting(
  port: AnyRoundPort, dealId: string, kind: RoundKind, want: string | undefined,
): Result<never> | undefined {
  const ended = port.endedNow();
  if (ended || !want || !port.outTooLong()) return ended;
  port.keepNote(dealId, { wanted: want, kind });
  return fail({ kind: 'rejected', message: port.messages.notStarted });
}
/** Waits one poll behind another PC's round of another kind, saying whom for; returns the `wanted` it wrote. */
async function waitBehind(
  port: AnyRoundPort, dealId: string, kind: RoundKind, R: RoundState | undefined, v: View, want: string | undefined,
): Promise<string | undefined> {
  const opening = port.liveOpening(v)?.[1];
  const by = R ? { who: R.def.who, label: R.def.label } : { who: opening?.who, label: opening?.label };
  port.waitFor(dealId, by);
  // a recheck of chosen items leaves no `wanted` line: no PC could carry it out
  if (!want && kind !== 'items') {
    want = `w_${ulid()}_${port.me}`;
    await port.say(dealId, { wanted: { id: want, kind, by: port.me, ...port.whoAmI() } });
  }
  await sleepUnlessStopped(port.poll, false);
  return want;
}
/**
 * This PC works its share of the round in the deal's lane. #2009: a stop that comes before the share's turn gives
 * the turn up (`stoppableTurn`). The share is the round's work, so this command's stop ends only its wait for it: the
 * round's owners decide whether the share goes on (`checkOwnership`). A cut is only what the connector or wait that saw
 * the stop marked (`isStopCut`); any other failure, even one that lands as the stop fires, is a failed share and is
 * kept, also when it lands after this command's wait has ended.
 */
export async function workShare<S>(port: CheckRoundPort<unknown, S>, dealId: string, roundId: string) {
  const st = port.mineOf(dealId);
  const failed = (e: unknown) => (isStopCut(e) ? undefined : port.failedShare(dealId, st, e));
  // #2009: the share is the round's work, shared with any other command waiting on it; this command's own stop ends
  // only its wait for it, and the round's owners decide whether the share goes on
  const share = stoppableTurn((go) => port.inLane(dealId, go), () => port.share(dealId, roundId));
  let stopWon = false;
  try {
    await untilStopped(share, currentStopSignal(), (reason) => {
      stopWon = true;
      throw stopCut(undefined, reason);
    });
  } catch (e) {
    await failed(e);
  }
  // a share that fails after this command's stop ended its wait is still the round's failure: kept, never dropped
  // #2009: and it stays in the backend's drain until it is done, so a close never comes before its last write
  if (stopWon) port.track(share.catch(failed));
}
