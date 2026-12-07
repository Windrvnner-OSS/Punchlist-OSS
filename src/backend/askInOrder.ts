/**
 * Parts asked of the model together, up to the gate's limit, and placed one at a time in their original order
 * (parallel checks, #1996). The ask is read-only model work; `place` writes what came back and may itself call the
 * model, so it takes no permit and runs on its own, one part after another.
 *
 * What is written is what asking one part at a time would have written: parts are placed in order up to the first one
 * that failed, whose error is thrown, and nothing after it is placed. A failed ask also starts no new ask. A `place`
 * that throws (a stale batch, say) starts no new ask either, and its error is thrown at once; asks still out finish
 * unseen, and their results are dropped.
 */
import { modelGate, type ModelGate } from './modelGate';

type Outcome<R> = { kind: 'done'; value: R } | { kind: 'failed'; error: unknown } | { kind: 'skipped' };

export async function askInOrder<P, R>(
  parts: readonly P[],
  ask: (part: P) => Promise<R>,
  place: (part: P, result: R) => Promise<void>,
  gate: ModelGate = modelGate,
): Promise<void> {
  let stopped = false;
  // The permit is taken by each ask in the caller's own context, in the order of the parts (the gate starts them first
  // come, first served), and given back as the ask ends. An ask never rejects: its failure is an outcome.
  const runs = parts.map(async (part): Promise<Outcome<R>> => {
    const release = await gate.acquire();
    let ran = false;
    try {
      if (stopped) return { kind: 'skipped' };
      ran = true;
      return { kind: 'done', value: await ask(part) };
    } catch (error) {
      stopped = true;
      return { kind: 'failed', error };
    } finally {
      release(ran);
    }
  });
  for (let at = 0; at < parts.length; at++) {
    const outcome = await runs[at];
    if (outcome.kind === 'failed') throw outcome.error;
    if (outcome.kind === 'skipped') continue;
    try {
      await place(parts[at], outcome.value);
    } catch (error) {
      stopped = true;
      throw error;
    }
  }
}
