import { randomUUID } from 'node:crypto';
import { chained } from '../domain/errors';
import { errorChainText } from '../domain/result';
import type { Folder } from './logRepository';

type LocalDataFolder = Pick<Folder, 'read' | 'move'>;

function setAsideLocalDataFile(folder: LocalDataFolder, name: string, cause: unknown): string {
  const backup = `${name}.damaged-${randomUUID()}`;
  const problem = `The damaged file could not be set aside: ${name}`;
  if (!folder.move) throw chained(problem, cause);
  try {
    folder.move(name, backup);
  } catch (error) {
    throw chained(`${problem} (${errorChainText(cause)})`, error);
  }
  return backup;
}

export function readLocalDataFile<T>(
  folder: LocalDataFolder, name: string, decode: (text: string | null) => T, warn: (message: string) => void,
): T {
  for (;;) {
    const text = folder.read(name);
    try {
      return decode(text);
    } catch (error) {
      if (text === null) throw error;
      if (folder.read(name) !== text) continue;
      const backup = setAsideLocalDataFile(folder, name, error);
      warn(`Saved app data was damaged. A copy was kept as ${backup}. ${errorChainText(error)}`);
      return decode(null);
    }
  }
}
