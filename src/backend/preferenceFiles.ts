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
export function preferenceFiles(folder: Folder, warn: (message: string) => void, freshHeartbeat = false) {
  let values: Record<string, unknown> | undefined;
  const load = () => {
    if (values) return values;
    const data = readLocalDataFile(folder, FILE, readValues, warn);
    const { alive } = readLocalDataFile(folder, ALIVE, readValues, warn);
    values = { ...data, alive: freshHeartbeat ? null : alive ?? null };
    return values;
  };

  function save(key: string, value: unknown) {
    const current = load();
    if (key === 'alive') {
      const text = JSON.stringify({ alive: value });
      const heartbeat = readValues(text);
      folder.write(ALIVE, text);
      values = { ...current, alive: heartbeat.alive ?? null };
      return;
    }
    const { alive, ...rest } = current;
    const next = { ...rest, [key]: value };
    if (value === null) delete next[key];
    const text = JSON.stringify(next);
    const written = readValues(text);
    folder.write(FILE, text);
    values = alive === undefined ? written : { ...written, alive };
  }

  return { load, save };
}
