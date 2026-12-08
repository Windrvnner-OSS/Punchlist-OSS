// A model call that never answers and ends when the stop it runs under aborts, as a held call on a real connector does
// (#2009). `stopped` is the stop it ran under, and `calls` counts the calls it took.
import { currentStopSignal, tokenHolder } from '../../src/backend/signInToken';
import { fail } from '../../src/domain/result';

export function hungModel() {
  const model = {
    calls: 0,
    stopped: undefined as AbortSignal | undefined,
    async call() {
      model.calls++;
      const stop = currentStopSignal();
      model.stopped = stop;
      // a stop that landed before the call started has already fired, as it has for a real signal
      await new Promise<void>((done) => {
        if (stop?.aborted) done();
        stop?.addEventListener('abort', () => done(), { once: true });
      });
      // a real connector reports a call its stop cut as the service not reached, marked as the stop's
      return fail({ kind: 'unreachable', reason: 'stopped', message: String(stop?.reason?.message ?? stop?.reason) });
    },
  };
  return model;
}

const holder = tokenHolder({ waitMs: 0, token: 'k' });

/** Runs `run` as the host runs a request: in a request scope that ends when the caller's connection `caller` does. */
export const inRequest = <T,>(caller: AbortController, run: () => Promise<T>): Promise<T> =>
  holder.withRequest(caller.signal, run);

/**
 * A model call that fails at the provider (not cut) just as the stop it runs under aborts (#2009): with `unreachable`,
 * as a service still busy after its retries, which a connector reports as the service not reached.
 */
export function failingAtStop(message: string, kind: 'failed' | 'unreachable' = 'failed') {
  const model = {
    calls: 0,
    async call() {
      model.calls++;
      const stop = currentStopSignal();
      await new Promise<void>((done) => stop?.addEventListener('abort', () => done(), { once: true }));
      return fail(kind === 'failed' ? { kind, message } : { kind, message: 'Not reached', cause: message });
    },
  };
  return model;
}
