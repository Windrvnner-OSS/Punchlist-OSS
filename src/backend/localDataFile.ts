import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { errorChainText } from '../domain/result';
import type { Folder } from './folder';

type LocalDataFolder = Pick<Folder, 'readBytes' | 'move' | 'placeWithoutReplacing' | 'remove' | 'pathOf'>
  & (Pick<Folder, 'read'> | Required<Pick<Folder, 'readBytes'>>);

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

function readSavedFile(folder: LocalDataFolder, name: string): Buffer | null {
  try {
    const bytes = folder.readBytes ? folder.readBytes(name) : 'read' in folder ? folder.read(name) : null;
    return bytes === null ? null : Buffer.from(bytes);
  } catch (error) {
    // Windows can report ENOENT and Unix ENOTDIR when a parent is a regular file.
    if (isKind(error, 'ENOENT', 'ENOTDIR')) {
      expected(error, 'ENOENT', 'ENOTDIR');
      return null;
    }
    throw chained(`The saved file could not be read: ${localDataPath(folder, name)}`, error);
  }
}

function restoreReplacement(folder: LocalDataFolder, name: string, moved: string, warn: (message: string) => void) {
  const saved = localDataPath(folder, moved);
  const problem = `Could not restore the replacement for ${localDataPath(folder, name)}. It was kept as ${saved}.`;
  try {
    if (!folder.placeWithoutReplacing || !folder.remove) throw new Error('The folder cannot restore files exclusively');
    folder.placeWithoutReplacing(moved, name);
  } catch (error) {
    if (!isKind(error, 'EEXIST')) throw chained(problem, error);
    expected(error, 'EEXIST');
    warn(`Another replacement is already live. The earlier replacement was kept as ${saved}.`);
    return;
  }
  try {
    folder.remove(moved);
  } catch (error) {
    warn(`The replacement was restored, but its copy could not be removed from ${saved}. ${errorChainText(error)}`);
  }
}

function inspectMovedFile(
  folder: LocalDataFolder, name: string, damaged: Buffer, cause: unknown, warn: (message: string) => void,
) {
  const problem = `The damaged file could not be set aside: ${localDataPath(folder, name)}`;
  if (!folder.move) throw chained(problem, cause);
  const id = randomUUID();
  const moved = `${name}.recovered-${id}`;
  try {
    folder.move(name, moved);
  } catch (error) {
    if (!isKind(error, 'ENOENT', 'ENOTDIR')) throw chained(`${problem} (${errorChainText(cause)})`, error);
    expected(error, 'ENOENT', 'ENOTDIR');
    return;
  }
  // The last read could be stale by the time the move runs. Only label the bytes we rejected as damaged.
  if (!readSavedFile(folder, moved)?.equals(damaged)) {
    restoreReplacement(folder, name, moved, warn);
    return;
  }
  const backup = `${name}.damaged-${id}`;
  try {
    folder.move(moved, backup);
  } catch (error) {
    throw chained(`Could not name the damaged copy kept as ${localDataPath(folder, moved)}`, error);
  }
  warn(`Saved app data was damaged. A copy was kept as ${localDataPath(folder, backup)}. ${errorChainText(cause)}`);
}

export function readLocalDataFile<T>(
  folder: LocalDataFolder, name: string, decode: (text: string | null) => T, warn: (message: string) => void,
): T {
  for (;;) {
    const bytes = readSavedFile(folder, name);
    try {
      return decode(bytes?.toString('utf8') ?? null);
    } catch (error) {
      if (bytes === null) throw error;
      if (!readSavedFile(folder, name)?.equals(bytes)) continue;
      inspectMovedFile(folder, name, bytes, error, warn);
    }
  }
}
