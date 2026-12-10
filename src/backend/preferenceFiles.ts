import type { Folder } from './logRepository';
import { readLocalDataFile } from './localDataFile';

const FILE = 'preferences.json';
const ALIVE = 'heartbeat.json';

function readValues(text: string | null): Record<string, unknown> {
  const raw: unknown = JSON.parse(text ?? '{}');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The local app data is unreadable');
  return raw as Record<string, unknown>;
}

/** Loads the local preference files on demand and keeps the last committed values in memory. */
export function preferenceFiles(folder: Folder, warn: (message: string) => void) {
  let values: Record<string, unknown> | undefined;
  const load = () => {
    if (values) return values;
    const data = readLocalDataFile(folder, FILE, readValues, warn);
    const { alive } = readLocalDataFile(folder, ALIVE, readValues, warn);
    values = { ...data, alive: alive ?? null };
    return values;
  };

  /** Read the file again before replacing it. A cached read is not authority to overwrite saved bytes. */
  function update<T>(key: string, edit: (value: unknown) => T): T {
    const file = key === 'alive' ? ALIVE : FILE;
    const current = readLocalDataFile(folder, file, readValues, warn);
    const value = edit(Object.hasOwn(current, key) ? current[key] : null);
    const next = { ...current, [key]: value };
    if (value === null && key !== 'alive') delete next[key];
    const text = JSON.stringify(next);
    const written = readValues(text);
    folder.write(file, text);
    if (values) {
      values = key === 'alive'
        ? { ...values, alive: written.alive ?? null }
        : { ...written, alive: values.alive ?? null };
    }
    return value;
  }

  return { load, update };
}
