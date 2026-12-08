/**
 * A read several callers share (#2009): a preview read, the unresolved phrasing run. It belongs to the callers waiting
 * on it: it ends when the last of them is stopped and goes on while another waits (`WorkOwners`). A caller's own stop
 * always ends its own wait at once. A read the host started (no caller's stop) is adopted and ends only with the host.
 */
import { ownerStop, WorkOwners } from '../backend/workOwners';
import { waitUnlessStopped } from '../backend/stopped';
import type { Result } from '../domain/result';
import type { Store } from './store';

export interface SharedRead<T> {
  readonly owners: WorkOwners;
  /** the read; the Store tracks it, so the host's drain waits for it */
  readonly pending: Promise<T>;
}

/** Starts a shared read for the caller now running, who owns it. `after` runs when it settles. */
export function startSharedRead<T>(
  store: Store, load: () => Promise<T>, after: (settled: Promise<T>) => Promise<T> = (read) => read,
): SharedRead<T> {
  const owners = new WorkOwners();
  owners.join(ownerStop(store.stopping));
  return { owners, pending: store.track(after(store.shared(load, owners.signal))) };
}

/** Whether a caller can still join `read`: one every owner has stopped is over, and the caller starts its own. */
export const joinable = (read: SharedRead<unknown> | undefined): read is SharedRead<unknown> =>
  !!read && !read.owners.signal.aborted;

/** The caller now running waits on `read` with its own stop, as one of its owners. */
export function waitOnSharedRead<T>(store: Store, read: SharedRead<Result<T>>): Promise<Result<T>> {
  const stop = ownerStop(store.stopping);
  read.owners.join(stop);
  const waiting = waitUnlessStopped(read.pending);
  return stop ? waiting.finally(() => read.owners.finish(stop)) : waiting;
}
