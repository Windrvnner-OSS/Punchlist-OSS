/**
 * Parts asked of the model together, up to the gate's limit, and placed one at a time in their original order
 * (parallel checks, #1996). The ask is read-only model work; `place` writes what came back and may itself call the
 * model. A part keeps its permit until it is placed, so at a limit of 1 the order is ask, place, ask, place, as when
 * parts are handled one at a time.
 *
 * What is written is what asking one part at a time would have written: parts are placed in order up to the first one
 * that failed, whose error is thrown, and nothing after it is placed. A failed ask also starts no new ask. A `place`
 * that throws (a stale batch, say) starts no new ask either, and its error is thrown at once; asks still out are
 * awaited first, so their usage is logged, and their results are dropped.
 */
import { noteSecondary } from '../ports/secondaryErrors';
import { modelGate, type ModelGate } from './modelGate';
import { currentStopSignal } from './signInToken';

type FailedAsk = { kind: 'failed'; error: unknown };

type Outcome<R> =
  | { kind: 'done'; value: R; release: (ran: boolean) => void }
  | FailedAsk
  | { kind: 'skipped' };

export async function askInOrder<P, R>(
  parts: readonly P[],
  ask: (part: P) => Promise<R>,
  place: (part: P, result: R) => Promise<void>,
  gate: ModelGate = modelGate,
  firstAlone = false,
): Promise<void> {
  let stopped = false;
  // With `firstAlone`, no other ask begins until the first has ended, so what a first ask finds out about the model
  // (that it takes no tool calls, say) is known to the rest, as when parts are handled one at a time (#1996).
  let firstEnded!: () => void;
  const firstOver = new Promise<void>((resolve) => { firstEnded = resolve; });
  // The permit is taken by each ask in the caller's own context, in the order of the parts (the gate starts them first
  // come, first served), and given back once the part is placed, skipped or failed. An ask never rejects: its failure
  // is an outcome.
  const runs = parts.map(async (part, at): Promise<Outcome<R>> => {
    if (firstAlone && at > 0) await firstOver;
    let release: (ran?: boolean) => void;
    try {
      // #2009: the request's stop ends a wait for a permit at once, even while the gate holds starts back after a
      // busy reply; the stopped part takes no slot and fails with the stop's cut, so no other ask starts
      release = await gate.acquire(currentStopSignal());
    } catch (error) {
      stopped = true;
      if (at === 0) firstEnded();
      return { kind: 'failed', error };
    }
    if (stopped) {
      release(false);
      return { kind: 'skipped' };
    }
    try {
      return { kind: 'done', value: await ask(part), release: once(release) };
    } catch (error) {
      stopped = true;
      release(true);
      return { kind: 'failed', error };
    } finally {
      if (at === 0) firstEnded();
    }
  });
  let primary: FailedAsk | undefined;
  try {
    await placeInOrder(parts, runs, place, (failed) => {
      stopped = true;
      primary = failed;
    });
  } finally {
    // Parts never placed still hold their permits, and a part waiting for one must be able to skip: give each back
    // as its ask ends, then wait for every ask to have ended.
    stopped = true;
    for (const run of runs) void run.then((outcome) => outcome.kind === 'done' && outcome.release(true));
    const outcomes = await Promise.all(runs);
    noteSecondary(otherFailures(outcomes, primary), 'finishing other ordered model asks');
  }
}

function otherFailures<R>(outcomes: Outcome<R>[], primary: FailedAsk | undefined): unknown[] {
  return outcomes.flatMap((outcome) => outcome.kind === 'failed' && outcome !== primary ? [outcome.error] : []);
}

function once(release: (ran: boolean) => void): (ran: boolean) => void {
  let given = false;
  return (ran) => {
    if (given) return;
    given = true;
    release(ran);
  };
}

async function placeInOrder<P, R>(
  parts: readonly P[],
  runs: Promise<Outcome<R>>[],
  place: (part: P, result: R) => Promise<void>,
  stop: (failed?: FailedAsk) => void,
): Promise<void> {
  for (let at = 0; at < parts.length; at++) {
    const outcome = await runs[at];
    if (outcome.kind === 'failed') {
      stop(outcome);
      throw outcome.error;
    }
    if (outcome.kind === 'skipped') continue;
    try {
      await place(parts[at], outcome.value);
    } catch (error) {
      stop();
      throw error;
    } finally {
      outcome.release(true);
    }
  }
}
