import { randomUUID } from 'node:crypto';
import { chained, copiedFields, expected, isKind } from '../domain/errors';
import { errorText } from '../domain/result';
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
    warn(`A recovery copy remains at ${localDataPath(folder, moved)}. ${errorText(error)}`);
  }
}

function placeRecoveryCopy(folder: LocalDataFolder, from: string, to: string): void {
  if (!folder.placeWithoutReplacing) throw new Error('The folder cannot restore files exclusively');
  folder.placeWithoutReplacing(from, to);
}

const replacementSuffix = '.recovered-replacement-';

function moveRecoveryCopy(folder: LocalDataFolder, from: string, to: string): string {
  try {
    if (!folder.move) throw new Error('The folder cannot move the recovery copy');
    folder.move(from, to);
    return localDataPath(folder, to);
  } catch (error) {
    const paths = `${localDataPath(folder, from)} or ${localDataPath(folder, to)}`;
    throw chained(`Could not move the earlier replacement. Recovery paths: ${paths}.`, error);
  }
}

/** Name the confirmed replacement separately from a rollback whose contents were not verified. */
function retainReplacement(folder: LocalDataFolder, name: string, moved: string): string {
  const id = moved.slice(name.length + '.recovered-'.length);
  return moveRecoveryCopy(folder, moved, `${name}${replacementSuffix}${id}`);
}

function restoreReplacement(
  folder: LocalDataFolder, name: string, moved: string, warn: (message: string) => void, confirmed = false,
) {
  const saved = localDataPath(folder, moved);
  try {
    placeRecoveryCopy(folder, moved, name);
  } catch (error) {
    const problem = `Could not restore the replacement for ${localDataPath(folder, name)}. Recovery path: ${saved}.`;
    if (!isKind(error, 'EEXIST')) throw chained(problem, error);
    expected(error, 'EEXIST');
    const retained = confirmed ? retainReplacement(folder, name, moved) : saved;
    warn(`Another replacement is already live. The earlier replacement was kept as ${retained}.`);
    return;
  }
  removeRecoveryCopy(folder, moved, warn);
}

function restoreOnFailure(
  folder: LocalDataFolder, name: string, moved: string, failure: Error, warn: (message: string) => void,
): never {
  warn(errorText(failure));
  try {
    restoreReplacement(folder, name, moved, warn);
  } catch (error) {
    throw recoveryError('The damaged file could not be recovered', failure, error);
  }
  throw failure;
}

/** Keep the rejected data's diagnostic and the failed recovery step as separate errors. */
function recoveryError(problem: string, cause: unknown, error: unknown): Error {
  return Object.assign(new AggregateError([error], problem, { cause }), copiedFields(error));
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
      const failure = recoveryError(problem, cause, error);
      let tookEffect: boolean | undefined;
      try {
        tookEffect = folder.list().includes(moved);
      } catch (inspection) {
        const at = localDataPath(folder, moved);
        throw recoveryError(`Could not check the recovery path: ${at}`, failure, inspection);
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
    const movedBytes = readSavedFile(folder, moved);
    if (movedBytes === null) throw new Error('The recovery copy disappeared after moving the saved file');
    matches = movedBytes.equals(damaged);
    // Keep the rollback source until the backup is complete, even when the placement reports an ambiguous failure.
    if (matches) placeRecoveryCopy(folder, moved, backup);
  } catch (error) {
    restoreOnFailure(folder, name, moved, recoveryError(problem, cause, error), warn);
  }
  if (!matches) {
    restoreReplacement(folder, name, moved, warn, true);
    return;
  }
  removeRecoveryCopy(folder, moved, warn);
  warn(`Saved app data was damaged. A copy was kept as ${localDataPath(folder, backup)}. ${errorText(cause)}`);
}

/** A matching completed backup makes a stray recovery source harmless, even after a restart. */
function unsettledRecovery(folder: LocalDataFolder, copy: string, prefix: string): boolean {
  try {
    const bytes = readSavedFile(folder, copy);
    if (bytes === null) return false;
    const backup = `${prefix}.damaged-${copy.slice(prefix.length + '.recovered-'.length)}`;
    return !readSavedFile(folder, backup)?.equals(bytes);
  } catch (error) {
    const problem = `Could not check the recovery copy at ${localDataPath(folder, copy)}`;
    throw Object.assign(chained(problem, error), { code: 'LOCAL_DATA_RECOVERY_PENDING' });
  }
}

/** Resume only a single, confirmed earlier replacement. A competing live file always wins. */
function resumeReplacement(folder: LocalDataFolder, name: string, copy: string): Buffer | null {
  try {
    placeRecoveryCopy(folder, copy, name);
  } catch (error) {
    if (!isKind(error, 'EEXIST', 'ENOENT')) {
      const problem = `Could not restore the recovery copy at ${localDataPath(folder, copy)}`;
      throw Object.assign(chained(problem, error), { code: 'LOCAL_DATA_RECOVERY_PENDING' });
    }
    expected(error, 'EEXIST', 'ENOENT');
    return readSavedFile(folder, name);
  }
  // A peer may replace the live name as soon as it is published. Keep the earlier bytes without replaying them.
  const id = copy.slice(name.length + replacementSuffix.length);
  try {
    moveRecoveryCopy(folder, copy, `${name}.restored-replacement-${id}`);
  } catch (error) {
    throw Object.assign(chained('Could not finish restoring the saved file', error), {
      code: 'LOCAL_DATA_RECOVERY_PENDING',
    });
  }
  return readSavedFile(folder, name);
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
  const [copy] = unsettled;
  if (copy?.startsWith(`${name}${replacementSuffix}`) && unsettled.length === 1) {
    const restored = resumeReplacement(folder, name, copy);
    if (restored !== null) return restored;
  }
  const paths = unsettled.map((copy) => localDataPath(folder, copy)).join(', ');
  const message = `The saved file is not at ${localDataPath(folder, name)}. Recovery copies: ${paths}`;
  throw Object.assign(new Error(message), { code: 'LOCAL_DATA_RECOVERY_PENDING' });
}

/** Refuse malformed bytes rather than rewriting them as U+FFFD on the next save. */
export function decodeSavedText(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function readLocalDataFile<T>(
  folder: LocalDataFolder, name: string, decode: (text: string | null, bytes: Buffer | null) => T,
  warn: (message: string) => void,
): T {
  for (;;) {
    const bytes = readLocalDataBytes(folder, name);
    try {
      return decode(bytes === null ? null : decodeSavedText(bytes), bytes);
    } catch (error) {
      if (bytes === null) throw error;
      if (!readSavedFile(folder, name)?.equals(bytes)) continue;
      inspectMovedFile(folder, name, bytes, error, warn);
    }
  }
}

/** Preserve exact bytes before changing one unreadable slot in an otherwise usable file (#2108). */
export function retainLocalData(
  folder: LocalDataFolder, name: string, bytes: Buffer | null, cause: Error,
): string {
  const backup = `${name}.damaged-${randomUUID()}`;
  const at = localDataPath(folder, backup);
  try {
    if (bytes === null || !readSavedFile(folder, name)?.equals(bytes)) {
      throw new Error('The saved file changed before the damaged data could be kept');
    }
    placeRecoveryCopy(folder, name, backup);
    if (!readSavedFile(folder, backup)?.equals(bytes) || !readSavedFile(folder, name)?.equals(bytes)) {
      throw new Error('The saved file changed while the damaged data was being kept');
    }
  } catch (error) {
    throw recoveryError(`Could not verify the retained file at ${at}`, cause, error);
  }
  return `Saved app data was damaged. A copy was kept as ${at}. ${errorText(cause)}`;
}
