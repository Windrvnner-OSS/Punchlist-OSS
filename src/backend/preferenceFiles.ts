import type { Folder } from './logRepository';
import { localDataPath, readLocalDataFile, retainLocalData } from './localDataFile';
import type { LocalEdit } from '../ports/local';
import { chained } from '../domain/errors';
import { noted } from '../ports/errorNotes';

const FILE = 'preferences.json';
const ALIVE = 'heartbeat.json';
const fileFor = (key: string) => key === 'alive' ? ALIVE : FILE;

function readValues(text: string | null): Record<string, unknown> {
  const raw: unknown = JSON.parse(text ?? '{}');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The local app data is unreadable');
  return raw as Record<string, unknown>;
}

function heartbeatDamage(alive: unknown): Error | undefined {
  if (alive == null) return undefined;
  if (typeof alive !== 'object' || Array.isArray(alive)
    || Object.values(alive).some((at) => typeof at !== 'string' || !Number.isFinite(Date.parse(at)))) {
    return new Error('The saved heartbeat contains unreadable entries');
  }
}

/** Loads the local preference files on demand and keeps the last committed values in memory. */
export function preferenceFiles(folder: Folder, warn: (message: string) => void, freshHeartbeat = false) {
  let ignoreOldHeartbeat = freshHeartbeat;
  let values: Record<string, unknown> | undefined;
  const load = () => {
    if (values) return values;
    const data = readLocalDataFile(folder, FILE, readValues, warn);
    const { alive } = readLocalDataFile(folder, ALIVE, readValues, warn);
    values = { ...data, alive: ignoreOldHeartbeat ? null : alive ?? null };
    return values;
  };

  /** Read the file again before replacing it. A cached read is not authority to overwrite saved bytes. */
  function update<T>(key: string, edit: LocalEdit<T>): T {
    const file = fileFor(key);
    const snapshot = readLocalDataFile(folder, file, (text, bytes) => ({ current: readValues(text), bytes }), warn);
    let warning: string | undefined;
    try {
      if (file === ALIVE) {
        const damage = heartbeatDamage(snapshot.current.alive);
        if (damage) warning = retainLocalData(folder, file, snapshot.bytes, damage);
        return saveUpdate(file, snapshot.current, key, edit);
      }
      return saveUpdate(file, snapshot.current, key, (value) => edit(value, (cause) => {
        warning = retainLocalData(folder, file, snapshot.bytes, cause);
      }));
    } catch (error) {
      throw chained(`The saved file could not be updated: ${localDataPath(folder, file)}`, error);
    } finally {
      if (warning) {
        try {
          // An observer must not run between verifying the recovery snapshot and publishing the edit.
          warn(warning);
        } catch (error) {
          noted(chained(warning, error), 'reporting the retained local data');
        }
      }
    }
  }

  function saveUpdate<T>(file: string, current: Record<string, unknown>, key: string, edit: (value: unknown) => T): T {
    const ignoreOldValue = key === 'alive' && ignoreOldHeartbeat;
    const value = edit(!ignoreOldValue && Object.hasOwn(current, key) ? current[key] : null);
    const next = { ...current, [key]: value };
    if (value === null && key !== 'alive') delete next[key];
    const text = JSON.stringify(next);
    const written = readValues(text);
    folder.write(file, text);
    if (key === 'alive') ignoreOldHeartbeat = false;
    refreshCachedValues(key, written);
    return value;
  }

  function refreshCachedValues(key: string, written: Record<string, unknown>) {
    if (!values) return;
    // The heartbeat and preferences commit in separate files. Refresh only the file that was written.
    values = key === 'alive'
      ? { ...values, alive: written.alive ?? null }
      : { ...written, alive: values.alive ?? null };
  }

  return { load, update, pathOf: (key: string) => localDataPath(folder, fileFor(key)) };
}
