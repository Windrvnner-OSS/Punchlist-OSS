import { fail, failedWith, ok, type Result } from '../domain/result';
import type { LocalStore, LocalEdit } from '../ports/local';
import type { Folder } from './logRepository';
import { preferenceFiles } from './preferenceFiles';
import { noted } from '../ports/errorNotes';
import { diskFull } from './repositoryFailures';

function saveRefusal(error: unknown) {
  if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
    return fail(diskFull(error));
  }
  return failedWith('The local app data could not be saved', error);
}

/** The host owns these local values. A refused read leaves the file untouched on a later write. */
export function hostPreferences(
  folder: Folder, warn: (message: string) => void, freshHeartbeat = false,
): LocalStore {
  const dataFiles = preferenceFiles(folder, warn, freshHeartbeat);
  const watchers = new Set<(key: string) => void>();

  function update<T>(key: string, edit: LocalEdit<T>): Result<T> {
    let value: T;
    try {
      value = dataFiles.update(key, edit);
    } catch (error) {
      return saveRefusal(error);
    }
    for (const watcher of watchers) {
      try {
        watcher(key);
      } catch (error) { noted(error, 'telling a preference watcher'); /* An observer cannot undo a committed write. */ }
    }
    return ok(value);
  }

  return {
    read(key) {
      const data = dataFiles.load();
      return Object.hasOwn(data, key) ? data[key] : null;
    },
    write(key, value) {
      const saved = update(key, () => value);
      return saved.ok ? ok(undefined) : saved;
    },
    update,
    pathOf: dataFiles.pathOf,
    watch(watcher) {
      watchers.add(watcher);
      return () => { watchers.delete(watcher); };
    },
  };
}
