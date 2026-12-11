import { randomUUID } from 'node:crypto';
import { errorText } from '../domain/result';
import type { Folder } from './logRepository';

function setAsideLocalDataFile(folder: Folder, name: string, warn: (message: string) => void, cause: unknown) {
  if (!folder.move) throw new Error(`The damaged file could not be set aside: ${name}`);
  const backup = `${name}.damaged-${randomUUID()}`;
  try {
    folder.move(name, backup);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  warn(`Saved app data was damaged. A copy was kept as ${backup}. ${errorText(cause)}`);
  return true;
}

export function readLocalDataFile<T>(
  folder: Folder, name: string, decode: (text: string | null) => T, warn: (message: string) => void,
): T {
  for (;;) {
    const text = folder.read(name);
    try {
      return decode(text);
    } catch (error) {
      if (text === null) throw error;
      if (folder.read(name) !== text) continue;
      if (setAsideLocalDataFile(folder, name, warn, error)) return decode(null);
    }
  }
}
