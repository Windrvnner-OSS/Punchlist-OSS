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
import { modelGate, type ModelGate } from './modelGate';

type Outcome<R> =
  | { kind: 'done'; value: R; release: (ran: boolean) => void }
  | { kind: 'failed'; error: unknown }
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
    const release = await gate.acquire();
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
  try {
    await placeInOrder(parts, runs, place, () => {
      stopped = true;
    });
  } finally {
    // Parts never placed (after a failure) still hold their permits; give them back.
    for (const outcome of await Promise.all(runs)) if (outcome.kind === 'done') outcome.release(true);
  }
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
  stop: () => void,
): Promise<void> {
  for (let at = 0; at < parts.length; at++) {
    const outcome = await runs[at];
    if (outcome.kind === 'failed') throw outcome.error;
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
