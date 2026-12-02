import type { Folder } from './logRepository';
import { readWindowFile } from './windowFile';

const FILE = 'window-local.json';
const ALIVE = 'window-alive.json';

function readValues(text: string | null): Record<string, unknown> {
  const raw: unknown = JSON.parse(text ?? '{}');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The window data is unreadable');
  return raw as Record<string, unknown>;
}

/** Loads the window files on demand and keeps the last committed values in memory. */
export function windowLocalFiles(folder: Folder, warn: (message: string) => void) {
  let values: Record<string, unknown> | undefined;
  const load = () => {
    if (values) return values;
    const data = readWindowFile(folder, FILE, readValues, warn);
    const heartbeat = readWindowFile(folder, ALIVE, (text) => {
      return text === null ? undefined : readValues(text);
    }, warn);
    values = heartbeat ? { ...data, alive: heartbeat.alive ?? null } : data;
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
    if (alive !== undefined && folder.size(ALIVE) < 0) folder.write(ALIVE, JSON.stringify({ alive }));
    const text = JSON.stringify(next);
    const written = readValues(text);
    folder.write(FILE, text);
    values = alive === undefined ? written : { ...written, alive };
  }

  return { load, save };
}
