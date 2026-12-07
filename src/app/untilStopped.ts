import { errorText, fail, type Result } from '../domain/result';

/** The failure a stopped command returns: it keeps the real reason the signal aborted with (#2009). */
export const stoppedFailure = (signal: AbortSignal): Result<never> =>
  fail({ kind: 'failed', message: errorText(signal.reason) });

/**
 * Settles with `stopped(reason)` as soon as `signal` aborts, whether or not `work` ever settles (#2009). A caller of a
 * shared read, lookup or round waits with this on its own signal, so a stop ends its wait and never the shared work
 * that other callers joined. The abandoned work keeps running.
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined, stopped: (reason: unknown) => T) {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => resolve(stopped(signal.reason));
    signal.addEventListener('abort', stop, { once: true });
    // a stop that landed while the work was starting has already fired
    if (signal.aborted) stop();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
