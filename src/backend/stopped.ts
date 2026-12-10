import { currentStopSignal, runStoppable } from './signInToken';
import { endedForStop, markCut, stopCut } from './stopCut';
import { failureDetails } from '../domain/failureDetails';
import { failureFrom, fail, type Result } from '../domain/result';

export { isStopCut, stopCut } from './stopCut';

/**
 * The failure a stopped command returns (#2009): it keeps the real reason the signal aborted with, and `cause`, what
 * the cut call or any other failure said. Its reason marks it as the stop's, so a caller never reads its words for it.
 */
export const stoppedFailure = (reason: unknown, cause?: string): Result<never> =>
  fail({ ...failureFrom(reason), reason: 'stopped', ...(cause ? { cause } : {}) });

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
 * The stop that ended this failed result, or nothing (#2009): only a failure the connector or wait that saw the stop
 * marked as its cut (`reason: 'stopped'` on the service not reached). Any other failure (the provider's own refusal,
 * or a service still busy after its retries) stays a provider failure even when it lands as the stop fires. `reason`
 * is the stop's own reason where this code runs under it, else what the cut call said.
 */
export function cutByStop(result: Result<unknown>): { reason: unknown } | undefined {
  if (result.ok || result.error.kind !== 'unreachable' || result.error.reason !== 'stopped') return undefined;
  const stop = currentStopSignal();
  return { reason: stop?.aborted ? stop.reason : (result.error.cause ?? result.error.message) };
}

/**
 * The result of a request that was stopped, as its caller sees it (#2009): a model call the stop cut becomes the
 * stopped failure with the stop's reason, and the connector's text stays as its cause. Any other result is kept.
 */
export function stopNotOutage<T>(result: Result<T>): Result<T> {
  const stop = cutByStop(result);
  if (!stop || result.ok || result.error.kind !== 'unreachable') return result;
  const { cause, message } = result.error;
  return fail({
    ...failureDetails(result.error), ...failureFrom(stop.reason), reason: 'stopped', cause: cause ?? message,
  });
}

/** Marks a connector's error as its stop's cut when `signal`, the call's own signal, ended for the stop in force. */
export const cutIfStopped = <E extends object>(error: E, signal: AbortSignal | undefined): E =>
  endedForStop(signal, currentStopSignal()) ? markCut(error) : error;

/** Waits on a model call, ended at once by its request's stop with a marked cut (`stopCut`) (#2009). */
export const untilCut = <T,>(work: Promise<T>): Promise<T> =>
  untilStopped(work, currentStopSignal(), (reason) => {
    throw stopCut(undefined, reason);
  });

/**
 * Whether a result is its stop's (#2009): the stopped failure a stop decided, or a call the stop cut (`cutByStop`).
 * A provider failure that lands as the stop fires is neither: its caller keeps and logs it as a failure.
 */
export const endedByStop = (result: Result<unknown>): boolean =>
  !result.ok && ((result.error.kind === 'failed' && result.error.reason === 'stopped') || !!cutByStop(result));

/**
 * Runs foreground work that returns a result under its request's stop (`runStoppable`), reporting a stop as one. Work
 * whose request has already stopped is not admitted: it ends with the stop's reason and starts nothing (#2009).
 */
export const runStoppableResult = <T,>(
  run: () => Result<T> | Promise<Result<T>>, connection?: AbortSignal,
): Promise<Result<T>> =>
  runStoppable(async () => stoppedNow() ?? stopNotOutage(await run()), connection);

/** A caller's wait on shared work, ended with a stopped failure when the request it runs in is stopped (#2009). */
export const waitUnlessStopped = <T,>(work: Promise<Result<T>>): Promise<Result<T>> =>
  untilStopped(work, currentStopSignal(), stoppedFailure);
