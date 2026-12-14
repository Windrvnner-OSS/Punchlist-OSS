import { noteSecondary } from '../ports/secondaryErrors';
import { jobsFor } from './jobRunner';
import { modelGate, type ModelGate } from './modelGate';
import { currentStopSignal } from './signInToken';

/** Hold job admission through placement so the ordered buffer cannot grow past the job limit (#1996). */
export async function askInOrder<P, R>(
  parts: readonly P[],
  ask: (part: P) => Promise<R>,
  place: (part: P, result: R) => Promise<void>,
  gate: ModelGate = modelGate,
): Promise<void> {
  const stop = currentStopSignal();
  const failed = new AbortController();
  const admission = stop ? AbortSignal.any([stop, failed.signal]) : failed.signal;
  const finished = parts.map(() => Promise.withResolvers<boolean>());
  const failures = new Map<number, unknown>();
  await jobsFor(gate).map(parts, async (part, index) => {
    if (admission.aborted) {
      finished[index].resolve(false);
      return;
    }
    let placed = false;
    try {
      const result = await ask(part);
      if (index > 0 && !await finished[index - 1].promise) return;
      await place(part, result);
      placed = true;
    } catch (error) {
      failures.set(index, error);
      failed.abort(error);
    } finally {
      finished[index].resolve(placed);
    }
  }, admission).catch((error) => {
    if (!failures.size) throw error;
    noteSecondary([error], 'stopping ordered model jobs');
  });
  if (!failures.size) return;
  const [primary, ...secondary] = [...failures].sort(([first], [second]) => first - second);
  noteSecondary(secondary.map(([, error]) => error), 'finishing other ordered model asks');
  throw primary[1];
}
