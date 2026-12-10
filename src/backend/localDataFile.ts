import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { errorChainText } from '../domain/result';
import type { Folder } from './folder';

type LocalDataFolder = Pick<Folder, 'read' | 'move' | 'pathOf'>;

export function localDataPath(folder: Pick<Folder, 'pathOf'>, name: string): string {
  return folder.pathOf?.(name) ?? name;
}

export function writeLocalDataFile(
  folder: Pick<Folder, 'write' | 'pathOf'>, name: string, text: string,
): void {
  try {
    folder.write(name, text);
  } catch (error) {
    throw chained(`The saved file could not be written: ${localDataPath(folder, name)}`, error);
  }
}

function readSavedFile(folder: LocalDataFolder, name: string): string | null {
  try {
    return folder.read(name);
  } catch (error) {
    throw chained(`The saved file could not be read: ${localDataPath(folder, name)}`, error);
  }
}

function setAsideLocalDataFile(folder: LocalDataFolder, name: string, cause: unknown): string | null {
  const backup = `${name}.damaged-${randomUUID()}`;
  const problem = `The damaged file could not be set aside: ${localDataPath(folder, name)}`;
  if (!folder.move) throw chained(problem, cause);
  try {
    folder.move(name, backup);
  } catch (error) {
    if (!isKind(error, 'ENOENT')) throw chained(`${problem} (${errorChainText(cause)})`, error);
    expected(error, 'ENOENT');
    return null;
  }
  return localDataPath(folder, backup);
}

export function readLocalDataFile<T>(
  folder: LocalDataFolder, name: string, decode: (text: string | null) => T, warn: (message: string) => void,
): T {
  for (;;) {
    const text = readSavedFile(folder, name);
    try {
      return decode(text);
    } catch (error) {
      if (text === null) throw error;
      if (readSavedFile(folder, name) !== text) continue;
      const backup = setAsideLocalDataFile(folder, name, error);
      // Another reader can move the file after the comparison. Read its replacement before using defaults.
      if (backup === null) continue;
      warn(`Saved app data was damaged. A copy was kept as ${backup}. ${errorChainText(error)}`);
      return decode(null);
    }
  }
}
