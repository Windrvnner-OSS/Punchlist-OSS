import { AsyncLocalStorage } from 'node:async_hooks';
import PQueue from 'p-queue';
import type { JobRunner } from '../ports/jobs';
import { interactiveCall, withCallPriority } from './callTrace';
import { modelGate, type ModelGate } from './modelGate';
import { queueWork } from './queueWork';
import { stopCut } from './stopCut';
import { noteSecondary } from '../ports/secondaryErrors';

const inside = new AsyncLocalStorage<{ ran: boolean }>();
export function markModelJobRan(): void {
  const job = inside.getStore();
  if (job) job.ran = true;
}

export const outsideModelJob = <T>(go: () => T): T => inside.exit(go);

export function createJobRunner(gate: ModelGate): JobRunner {
  const queue = new PQueue({ concurrency: gate.limit() });
  gate.onLimitChange((limit) => { queue.concurrency = limit; });
  return {
    async map(parts, job, stop, priority = interactiveCall() === false ? 0 : 1) {
      if (inside.getStore()) throw new Error('Cannot start jobs from inside a model job');
      queue.concurrency = gate.limit();
      const restore = AsyncLocalStorage.snapshot();
      const failed = new AbortController();
      const waiting = stop ? AbortSignal.any([stop, failed.signal]) : failed.signal;
      const failures = new Map<number, unknown>();
      const pending = parts.map((part, index) => queueWork(queue, () => restore(async () => {
        const run = { ran: false };
        const finish = gate.beginRun();
        try {
          return await inside.run(run, () => withCallPriority(priority > 0, () => job(part, index)));
        } catch (error) {
          failures.set(index, error);
          failed.abort(error);
          throw error;
        } finally {
          finish(run.ran);
        }
      }), priority, waiting));
      const outcomes = await Promise.allSettled(pending);
      if (failures.size) {
        // Only started jobs count, in input order, after every started job has drained.
        const [primary, ...secondary] = [...failures].sort(([first], [second]) => first - second)
          .map(([, error]) => error);
        noteSecondary(secondary, 'finishing other model jobs');
        throw primary;
      }
      return outcomes.map((outcome) => {
        if (outcome.status === 'fulfilled') return outcome.value;
        throw stop?.aborted ? stopCut(outcome.reason, stop.reason) : outcome.reason;
      });
    },
  };
}

const runners = new WeakMap<ModelGate, JobRunner>();

export function jobsFor(gate = modelGate): JobRunner {
  const existing = runners.get(gate);
  if (existing) return existing;
  const runner = createJobRunner(gate);
  runners.set(gate, runner);
  return runner;
}
