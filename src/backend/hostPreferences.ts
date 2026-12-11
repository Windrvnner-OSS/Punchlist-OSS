import { diskFull } from './repositoryFailures';
import { fail, failedWith, ok, type Result } from '../domain/result';
import type { LocalStore } from '../ports';
import type { Folder } from './logRepository';
import { preferenceFiles } from './preferenceFiles';
import { noted } from '../ports/errorNotes';

function saveRefusal(error: unknown) {
  if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
    return fail(diskFull(error));
  }
  return failedWith('The local app data could not be saved', error);
}

/** The host owns these local values. A refused read leaves the file untouched on a later write. */
export function hostPreferences(folder: Folder, warn: (message: string) => void, freshHeartbeat = false): LocalStore {
  const { load, save } = preferenceFiles(folder, warn, freshHeartbeat);
  const watchers = new Set<(key: string) => void>();

  function write(key: string, value: unknown): Result<void> {
    try {
      save(key, value);
    } catch (error) {
      return saveRefusal(error);
    }
    for (const watcher of watchers) {
      try {
        watcher(key);
      } catch (error) { noted(error, 'telling a preference watcher'); /* An observer cannot undo a committed write. */ }
    }
    return ok(undefined);
  }

  return {
    read(key) {
      const data = load();
      return Object.hasOwn(data, key) ? data[key] : null;
    },
    write,
    watch(watcher) {
      watchers.add(watcher);
      return () => { watchers.delete(watcher); };
    },
  };
}
