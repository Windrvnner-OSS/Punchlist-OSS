import { fail, notFound, settled, type Result } from '../domain/result';
import type { Store } from './store';

interface FolderRuntime {
  active(): boolean;
  freeze(frozen: boolean): void;
  checkpoint(): boolean;
}

type Runtime = FolderRuntime & { held: boolean; retired: boolean };
const runtimes = new WeakMap<Store, Runtime>();

export function bindFolderRuntime(store: Store, runtime: FolderRuntime) {
  runtimes.set(store, { ...runtime, held: false, retired: false });
}

export const staleWindow = () => fail(notFound('Catalog session is no longer available'));

/** #1739: A previously admitted continuation must still belong to the same folder. */
export function folderAdmission(store: Store) {
  const runtime = runtimes.get(store);
  if (!runtime) return;
  if (runtime.retired || !runtime.active()) return staleWindow();
  if (runtime.held) return fail({ kind: 'failed', message: 'The Punchlist folder is being changed.' });
}

export async function replaceWindowFolder(store: Store | undefined, use: () => Promise<Result<void>>) {
  const runtime = store && runtimes.get(store);
  if (!runtime) return settled(use);
  runtime.held = true;
  try {
    runtime.freeze(true);
    if (!runtime.checkpoint()) {
      const message = 'Your changes couldn’t be saved on this PC. Try changing the folder again.';
      return fail({ kind: 'failed', message });
    }
    return await settled(use);
  } finally {
    runtime.retired = !runtime.active();
    if (!runtime.retired) {
      runtime.held = false;
      runtime.freeze(false);
    }
  }
}
