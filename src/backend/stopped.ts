import { currentStopSignal, runStoppable } from './signInToken';
import { errorText, fail, type Result } from '../domain/result';

/**
 * The failure a stopped command returns (#2009): it keeps the real reason the signal aborted with, and `cause`, what
 * the cut call or any other failure said. Its reason marks it as the stop's, so a caller never reads its words for it.
 */
export const stoppedFailure = (reason: unknown, cause?: string): Result<never> =>
  fail({ kind: 'failed', reason: 'stopped', message: errorText(reason), ...(cause ? { cause } : {}) });

/** The stopped failure when the request this code serves has been stopped, else nothing (#2009). */
export function stoppedNow(): Result<never> | undefined {
  const stop = currentStopSignal();
  return stop?.aborted ? stoppedFailure(stop.reason) : undefined;
}

/**
 * Settles with `stopped(reason)` (or rejects, when `stopped` throws) as soon as `signal` aborts, whether or not
 * `work` ever settles (#2009). A caller of a shared read, lookup or round waits with this on its own signal, so a
 * stop ends its wait and never the shared work that other callers joined. The abandoned work keeps running.
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined, stopped: (reason: unknown) => T) {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const release = onStop(signal, () => {
      try {
        resolve(stopped(signal.reason));
      } catch (error) {
        reject(error);
      }
    });
    work.then(resolve, reject).finally(release);
  });
}

/**
 * Runs `stop` once when `signal` aborts, or at once when it already has (a stop that landed while the work was
 * starting) (#2009). Returns the release, which removes the listener once the work it guards is over.
 */
export function onStop(signal: AbortSignal | undefined, stop: () => void): () => void {
  if (!signal) return () => undefined;
  if (signal.aborted) {
    stop();
    return () => undefined;
  }
  signal.addEventListener('abort', stop, { once: true });
  return () => signal.removeEventListener('abort', stop);
}

/**
 * The stop that ended this failed result, or nothing (#2009). A connector reports a call its stop cut as the service
 * not reached, so only that failure, once the stop has fired, is the stop's. Any other failure (the provider's own
 * refusal or error) stays a provider failure even when it lands as the stop fires.
 */
export function cutByStop(result: Result<unknown>): AbortSignal | undefined {
  const stop = currentStopSignal();
  if (result.ok || result.error.kind !== 'unreachable' || !stop?.aborted) return undefined;
  return stop;
}

/**
 * The result of a request that was stopped, as its caller sees it (#2009): a model call the stop cut reads as the
 * service not reached, so that failure becomes the stopped failure with the stop's reason, and the connector's text
 * stays as its cause. Any other result, and every result of a request that was not stopped, is kept as it is.
 */
export function stopNotOutage<T>(result: Result<T>): Result<T> {
  const stop = cutByStop(result);
  if (!stop || result.ok || result.error.kind !== 'unreachable') return result;
  return stoppedFailure(stop.reason, result.error.cause ?? result.error.message);
}

/**
 * Whether a result is its stop's (#2009): the stopped failure a stop decided, or a call the stop cut (`cutByStop`).
 * A provider failure that lands as the stop fires is neither: its caller keeps and logs it as a failure.
 */
export const endedByStop = (result: Result<unknown>): boolean =>
  !result.ok && ((result.error.kind === 'failed' && result.error.reason === 'stopped') || !!cutByStop(result));

/** Runs foreground work that returns a result under its request's stop (`runStoppable`), reporting a stop as one. */
export const runStoppableResult = <T,>(
  run: () => Result<T> | Promise<Result<T>>, connection?: AbortSignal,
): Promise<Result<T>> =>
  runStoppable(async () => stopNotOutage(await run()), connection);

/** A caller's wait on shared work, ended with a stopped failure when the request it runs in is stopped (#2009). */
export const waitUnlessStopped = <T,>(work: Promise<Result<T>>): Promise<Result<T>> =>
  untilStopped(work, currentStopSignal(), stoppedFailure);
