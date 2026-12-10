/**
 * The typed mark of a call its request's stop ended (#2009). Only the connector or the wait that saw the stop end its
 * own call sets it, so no caller infers a stop from timing: a real outage that lands as the stop fires has no mark and
 * stays an outage, kept and logged.
 */
import { SERVICE } from '../control';
import { copiedFields } from '../domain/errors';
import { errorChainTextWithModel } from '../domain/result';

/** A call the stop ended: the service not reached, marked as the stop's. */
export type StopCut = Error & { code: 'unreachable'; stopCut: true };

/** The error a wait throws when the stop ends it: the stop's reason, with what the call said (`cause`) where known. */
export function stopCut(cause: unknown, reason: unknown): StopCut {
  const message = `${SERVICE} could not be reached: ${errorChainTextWithModel(reason)}`;
  const error = new Error(message, cause === undefined ? {} : { cause });
  return Object.assign(error, copiedFields(reason), { code: 'unreachable' as const, stopCut: true as const });
}

/** Marks a connector's own error for a call its stop ended. */
export const markCut = <E extends object>(error: E): E & { stopCut: true } =>
  Object.assign(error, { stopCut: true as const });

/** Whether an error carries the stop's mark. */
export const isStopCut = (error: unknown): boolean => (error as { stopCut?: unknown } | null)?.stopCut === true;

/**
 * Whether the call whose own signal is `signal` ended because `stop` aborted: both have aborted, with the same reason.
 * A call's time limit aborts with a reason of its own, so a call that ran out of time is not the stop's.
 */
export const endedForStop = (signal: AbortSignal | undefined, stop: AbortSignal | undefined): boolean =>
  !!signal?.aborted && !!stop?.aborted && signal.reason === stop.reason;
