import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { errorChainText } from '../domain/result';
import type { Folder } from './folder';

type LocalDataFolder = Pick<Folder, 'readBytes' | 'move' | 'placeWithoutReplacing' | 'remove' | 'pathOf'>
  & Partial<Pick<Folder, 'list'>>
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

function removeRecoveryCopy(
  folder: LocalDataFolder, moved: string, warn: (message: string) => void,
): void {
  try {
    if (!folder.remove) throw new Error('The folder cannot remove the recovery copy');
    folder.remove(moved);
  } catch (error) {
    warn(`A recovery copy remains at ${localDataPath(folder, moved)}. ${errorChainText(error)}`);
  }
}

function placeRecoveryCopy(folder: LocalDataFolder, from: string, to: string): void {
  if (!folder.placeWithoutReplacing) throw new Error('The folder cannot restore files exclusively');
  folder.placeWithoutReplacing(from, to);
}

function restoreReplacement(folder: LocalDataFolder, name: string, moved: string, warn: (message: string) => void) {
  const saved = localDataPath(folder, moved);
  try {
    placeRecoveryCopy(folder, moved, name);
  } catch (error) {
    const problem = `Could not restore the replacement for ${localDataPath(folder, name)}. Recovery path: ${saved}.`;
    if (!isKind(error, 'EEXIST')) throw chained(problem, error);
    expected(error, 'EEXIST');
    warn(`Another replacement is already live. The earlier replacement was kept as ${saved}.`);
    return;
  }
  removeRecoveryCopy(folder, moved, warn);
}

function restoreOnFailure(
  folder: LocalDataFolder, name: string, moved: string, failure: Error, warn: (message: string) => void,
): never {
  warn(errorChainText(failure));
  try {
    restoreReplacement(folder, name, moved, warn);
  } catch (error) {
    throw chained(errorChainText(failure), error);
  }
  throw failure;
}

function inspectMovedFile(
  folder: LocalDataFolder, name: string, damaged: Buffer, cause: unknown, warn: (message: string) => void,
) {
  const problem = `The damaged file could not be set aside: ${localDataPath(folder, name)}`;
  if (!folder.move || !folder.placeWithoutReplacing || !folder.remove || !folder.list) {
    throw chained(`${problem}. The folder cannot safely recover the file after a move`, cause);
  }
  const id = randomUUID();
  const moved = `${name}.recovered-${id}`;
  try {
    folder.move(name, moved);
  } catch (error) {
    if (!isKind(error, 'ENOENT', 'ENOTDIR')) {
      const failure = chained(`${problem} (${errorChainText(cause)})`, error);
      let tookEffect: boolean | undefined;
      try {
        tookEffect = folder.list().includes(moved);
      } catch (inspection) {
        throw chained(errorChainText(failure), inspection);
      }
      if (tookEffect) restoreOnFailure(folder, name, moved, failure, warn);
      throw failure;
    }
    expected(error, 'ENOENT', 'ENOTDIR');
    return;
  }
  const backup = `${name}.damaged-${id}`;
  let matches: boolean;
  try {
    // The last read can be stale by the time the move runs. Only label the bytes we rejected as damaged.
    matches = !!readSavedFile(folder, moved)?.equals(damaged);
    // Keep the rollback source until the backup is complete, even when the placement reports an ambiguous failure.
    if (matches) placeRecoveryCopy(folder, moved, backup);
  } catch (error) {
    restoreOnFailure(folder, name, moved, chained(`${problem} (${errorChainText(cause)})`, error), warn);
  }
  if (!matches) {
    restoreReplacement(folder, name, moved, warn);
    return;
  }
  removeRecoveryCopy(folder, moved, warn);
  warn(`Saved app data was damaged. A copy was kept as ${localDataPath(folder, backup)}. ${errorChainText(cause)}`);
}

/** A matching completed backup makes a stray recovery source harmless, even after a restart. */
function unsettledRecovery(folder: LocalDataFolder, copy: string, prefix: string): boolean {
  const bytes = readSavedFile(folder, copy);
  if (bytes === null) return false;
  const backup = `${prefix}.damaged-${copy.slice(prefix.length + '.recovered-'.length)}`;
  return !readSavedFile(folder, backup)?.equals(bytes);
}

/** A failed rollback must not authorize reads or writes using defaults, including after a restart. */
export function readLocalDataBytes(folder: LocalDataFolder, name: string): Buffer | null {
  const bytes = readSavedFile(folder, name);
  if (bytes !== null || !folder.list) return bytes;
  let retained: string[];
  try {
    retained = folder.list().filter((copy) => copy.startsWith(`${name}.recovered-`));
  } catch (error) {
    expected(error, 'ENOENT', 'ENOTDIR');
    return null;
  }
  if (!retained.length) return null;
  const live = readSavedFile(folder, name);
  if (live !== null) return live;
  const unsettled = retained.filter((copy) => unsettledRecovery(folder, copy, name));
  if (!unsettled.length) return readSavedFile(folder, name);
  const paths = unsettled.map((copy) => localDataPath(folder, copy)).join(', ');
  const message = `The saved file is not at ${localDataPath(folder, name)}. Recovery copies: ${paths}`;
  throw Object.assign(new Error(message), { code: 'LOCAL_DATA_RECOVERY_PENDING' });
}

export function readLocalDataFile<T>(
  folder: LocalDataFolder, name: string, decode: (text: string | null) => T, warn: (message: string) => void,
): T {
  for (;;) {
    const bytes = readLocalDataBytes(folder, name);
    try {
      return decode(bytes?.toString('utf8') ?? null);
    } catch (error) {
      if (bytes === null) throw error;
      if (!readSavedFile(folder, name)?.equals(bytes)) continue;
      inspectMovedFile(folder, name, bytes, error, warn);
    }
  }
}
