import { chained } from '../../src/domain/errors';
import { deferred } from './deferred';

type Stage =
  | { kind: 'waiting'; release: () => void }
  | { kind: 'complete' }
  | { kind: 'failed'; error: unknown };

/** Advance a single running workflow by counted checkpoints, with no polling or deadline override. */
export function steppedRun<T>(run: (pause: () => Promise<void>) => Promise<T>) {
  let next = deferred<Stage>();
  let current = next;
  let waiting: (() => void) | undefined;
  let cancelled = false;
  const pause = async () => {
    const resume = deferred<void>();
    waiting = () => resume.resolve();
    const reached = next;
    next = deferred<Stage>();
    reached.resolve({ kind: 'waiting', release: waiting });
    if (!cancelled) await resume.promise;
    waiting = undefined;
    if (cancelled) throw new Error('The counted workflow was cancelled');
  };
  const result = Promise.resolve().then(() => run(pause));
  const finished = result.then<Stage, Stage>(
    () => ({ kind: 'complete' }),
    (error) => ({ kind: 'failed', error }),
  );
  const observe = async () => {
    const stage = await Promise.race([current.promise, finished]);
    if (stage.kind === 'failed') throw chained('The workflow failed before the next checkpoint', stage.error);
    return stage;
  };
  return {
    async advance(last: boolean) {
      const stage = await observe();
      if (stage.kind === 'complete') throw new Error('The workflow ended before all expected checkpoints');
      current = next;
      stage.release();
      const reached = await observe();
      if (last && reached.kind === 'waiting') throw new Error('The workflow reached an extra checkpoint');
      if (!last && reached.kind === 'complete') throw new Error('The workflow ended before all expected checkpoints');
    },
    result,
    async close() {
      cancelled = true;
      waiting?.();
      await finished;
    },
  };
}
