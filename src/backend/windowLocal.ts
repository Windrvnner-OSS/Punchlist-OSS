import { fail, failedWith, ok, type Result } from '../domain/result';
import type { LocalStore } from '../ports';
import type { LocalChange, LocalReceipt, LocalSnapshot } from '../ports/localState';
import type { Folder } from './logRepository';

const FILE = 'window-local.json';

function readValues(folder: Folder): Record<string, unknown> {
  const raw: unknown = JSON.parse(folder.read(FILE) ?? '{}');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The window data is unreadable');
  return raw as Record<string, unknown>;
}

function validRevision(seen: number | undefined) {
  return seen === undefined || (Number.isInteger(seen) && seen >= 0);
}

function saveRefusal(error: unknown) {
  if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
    return fail({ kind: 'storageFull', message: 'The disk is full' });
  }
  return failedWith('The window data could not be saved', error);
}

/** The install's window data. A refused read leaves its file untouched on a later write. */
export function windowLocal(folder: Folder) {
  let values: Record<string, unknown> | undefined;
  let revision = 0;
  const revisions = new Map<string, number>();
  const watchers = new Set<(change: LocalChange) => void>();
  const load = () => (values ??= readValues(folder));
  const read = (key: string) => {
    const data = load();
    return Object.hasOwn(data, key) ? data[key] : null;
  };
  const watchChanges = (watcher: (change: LocalChange) => void) => {
    watchers.add(watcher);
    return () => { watchers.delete(watcher); };
  };

  function notify(change: LocalChange) {
    for (const watch of watchers) {
      try { watch(change); } catch { /* A disconnected observer cannot undo a committed write. */ }
    }
  }

  function snapshot(): Result<LocalSnapshot> {
    try { return ok({ revision, values: load() }); }
    catch (error) { return failedWith('The window data could not be read', error); }
  }

  function put(key: string, value: unknown, seen?: number): Result<LocalReceipt> {
    if (typeof key !== 'string' || !validRevision(seen)) {
      return fail({ kind: 'invalid', message: 'Invalid window data key or revision' });
    }
    let change: LocalChange;
    try {
      const current = revisions.get(key) ?? 0;
      if (current > (seen ?? current)) {
        return ok({ stale: true, change: { key, revision: current, value: read(key) } });
      }
      const next = { ...load(), [key]: value };
      if (value === null) delete next[key];
      const text = JSON.stringify(next);
      const written = JSON.parse(text) as Record<string, unknown>;
      folder.write(FILE, text);
      values = written;
      revisions.set(key, ++revision);
      change = { key, revision, value: read(key) };
    } catch (error) { return saveRefusal(error); }
    notify(change);
    return ok({ change });
  }

  const local: LocalStore = {
    read,
    write(key, value) {
      const result = put(key, value);
      return result.ok ? ok(undefined) : result;
    },
    watch: (watcher) => watchChanges(({ key }) => watcher(key)),
  };
  return { ...local, snapshot, put, watchChanges };
}
