import { currentStopSignal } from '../backend/signInToken';
import { stoppedFailure, untilStopped } from '../backend/stopped';
import type { Result } from '../domain/result';

export { stoppedFailure, stoppedNow, untilStopped } from '../backend/stopped';

/** A caller's wait on shared work, ended with a stopped failure when the request it runs in is stopped (#2009). */
export const waitUnlessStopped = <T,>(work: Promise<Result<T>>): Promise<Result<T>> =>
  untilStopped(work, currentStopSignal(), stoppedFailure);

