/**
 * How work a request starts runs when it must outlive that request (#2009): it never takes the request's stop, only
 * the host's (`stopping`, aborted when the host stops). The Store runs its detached and shared work through these.
 */
import { withHostSignIn, withHostStop, withoutSignInRequest, withStopSignal } from '../backend/signInToken';
import { runAsWork } from '../backend/workOwners';

/**
 * Runs background work a request starts that must outlive it (an index start or watcher, a folder look, an automatic
 * lookup, a check round) under the host's stop only. Background work never waits for sign-in (#1739), so it runs
 * outside the request's sign-in wait too.
 */
export function detachedRun<T>(stopping: AbortSignal | undefined, run: () => T): T {
  return withoutSignInRequest(() => withStopSignal(stopping, run));
}

/**
 * Runs a shared read that later callers join (a preview read, the issues list attachment, the phrasing run) under the
 * host's stop and the stop of the callers waiting on it (`owned`, from `WorkOwners`): it ends when the host stops, or
 * when the last caller waiting on it is stopped. Its sign-in wait is the host's, so a refused or expired token still
 * waits for its replacement, and a caller leaving while another waits cannot end that wait. Work no caller owns (the
 * issues list attachment, a file write a stop does not touch) passes no `owned`.
 */
export function sharedRun<T>(stopping: AbortSignal | undefined, run: () => T, owned?: AbortSignal): T {
  const stops = [stopping, owned].filter((stop) => stop !== undefined);
  const stop = stops.length > 1 ? AbortSignal.any(stops) : stops[0];
  return runAsWork(() => withStopSignal(stop, () => withHostSignIn(stop, run)));
}

/**
 * Runs a request's effect so that it ends when the host stops, and keeps the stop of the request it runs in. Only
 * Draft all's batch dispatches effects inside a request's stop, so its drafts end with the request that runs the
 * batch; every other effect is dispatched outside any request's stop and ends only on `stop host`.
 */
export function effectRun<T>(stopping: AbortSignal | undefined, run: () => T): T {
  return withHostStop(stopping, run);
}
