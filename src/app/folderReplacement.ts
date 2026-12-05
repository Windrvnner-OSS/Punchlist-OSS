import { fail, notFound, settled, type Result } from '../domain/result';
import type { Store } from './store';

interface FolderRuntime {
  active(): boolean;
  freeze(frozen: boolean): void;
  checkpoint(): boolean;
  pendingFields?(): Iterable<Promise<unknown>>;
}

export const FOLDER_CHANGE_WAIT_MS = 60_000;
export const STILL_SAVING = 'The Punchlist folder wasn’t changed: the app is still saving to the folder it had';

type Runtime = FolderRuntime & {
  replacing?: Promise<void>;
  retired: boolean;
  writes: Set<Promise<unknown>>;
};
const runtimes = new WeakMap<Store, Runtime>();

export function bindFolderRuntime(store: Store, runtime: FolderRuntime) {
  runtimes.set(store, { ...runtime, retired: false, writes: new Set() });
}

export const staleWindow = () => fail(notFound('Catalog session is no longer available'));

/** #1739: A previously admitted continuation must still belong to the same folder. */
export function folderAdmission(store: Store) {
  const runtime = runtimes.get(store);
  if (!runtime) return;
  if (runtime.retired || !runtime.active()) return staleWindow();
  if (runtime.replacing) return fail({ kind: 'failed', message: 'The Punchlist folder is being changed.' });
}

/** A route projected while the old window is held can be opened once folder admission resumes. */
export function folderReplacementPending(store: Store) {
  return runtimes.get(store)?.replacing;
}

/** #1739: A journal write and its target transaction belong to the same folder. */
export function trackFolderWrite<T>(store: Store, work: Promise<T>): Promise<T> {
  const writes = runtimes.get(store)?.writes;
  if (!writes) return work;
  writes.add(work);
  const finished = () => { writes.delete(work); };
  void work.then(finished, finished);
  return work;
}

async function drainFolderWrites(writes: readonly Promise<unknown>[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((done) => { timer = setTimeout(() => done(false), FOLDER_CHANGE_WAIT_MS); });
  try {
    return await Promise.race([Promise.allSettled(writes).then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const refusedCheckpoint = () => fail({
  kind: 'failed', message: 'Your changes couldn’t be saved on this PC. Try changing the folder again.',
});

async function checkpointBeforeReplacement(runtime: Runtime) {
  if (!runtime.checkpoint()) return refusedCheckpoint();
  const writes = [...runtime.writes, ...(runtime.pendingFields?.() ?? [])];
  if (!writes.length) return;
  if (!await drainFolderWrites(writes)) return fail({ kind: 'failed', message: STILL_SAVING });
  // Completing field saves can change what the first checkpoint kept.
  if (!runtime.checkpoint()) return refusedCheckpoint();
}

export async function replaceWindowFolder<T>(store: Store | undefined, use: () => Promise<Result<T>>) {
  const runtime = store && runtimes.get(store);
  if (!runtime) return settled(use);
  let release!: () => void;
  runtime.replacing = new Promise((resolve) => { release = resolve; });
  try {
    runtime.freeze(true);
    const refused = await checkpointBeforeReplacement(runtime);
    if (refused) return refused;
    return await settled(use);
  } finally {
    runtime.retired = !runtime.active();
    runtime.replacing = undefined;
    release();
    if (!runtime.retired) runtime.freeze(false);
  }
}
