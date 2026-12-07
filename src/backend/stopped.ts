import { currentStopSignal } from './signInToken';
import { errorText, fail, type Result } from '../domain/result';

/** The failure a stopped command returns: it keeps the real reason the signal aborted with (#2009). */
export const stoppedFailure = (reason: unknown): Result<never> => fail({ kind: 'failed', message: errorText(reason) });

/** The stopped failure when the request this code serves has been stopped, else nothing (#2009). */
export function stoppedNow(): Result<never> | undefined {
  const stop = currentStopSignal();
  return stop?.aborted ? stoppedFailure(stop.reason) : undefined;
}
