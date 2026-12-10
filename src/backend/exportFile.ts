import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { fail, failedWith, invalid, notFound, ok } from '../domain/result';
import type { FileSystem } from '../ports';
import { folderOverlapProblem } from './cleanupPaths';
import { retryWhenBusy } from './nodeFolder';
import { placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const exists = () => fail({ kind: 'conflict', message: 'The destination file already exists' });
const missing = () => fail(notFound('The destination folder does not exist'));

/** A destination is usable when it is a full path in a writable folder and nothing is there: nothing is replaced. */
export async function checkExportPath(
  path: string, roots: readonly string[] = [],
): ReturnType<NonNullable<FileSystem['checkPath']>> {
  if (!isAbsolute(path)) return fail(invalid('Give the full path of the destination file'));
  // #2108: Check the actual file, so a sibling of app storage is still a valid destination.
  const overlap = folderOverlapProblem('Export destination', path, roots);
  if (overlap) return fail(invalid(overlap));
  const folder = dirname(path);
  try {
    const parent = await stat(folder);
    if (!parent.isDirectory()) return missing();
    if (!(parent.mode & 0o222)) return fail(invalid('The destination folder is read-only'));
    await access(folder, constants.W_OK);
    const target = await lstat(path).catch((error: unknown) => {
      if (code(error) !== 'ENOENT') throw error;
      return undefined;
    });
    return target ? exists() : ok(undefined);
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    return failedWith('The destination cannot be written', error);
  }
}

export async function writeFileAtPath(
  path: string, bytes: Uint8Array, roots: readonly string[] = [],
): ReturnType<NonNullable<FileSystem['writePath']>> {
  const checked = await checkExportPath(path, roots);
  if (!checked.ok) return checked;
  try {
    // Placement never replaces a destination. If a linkless copy fails and cannot be isolated safely, the error
    // names the full staged export so it can be recovered without deleting a competing file.
    replaceFile(path, bytes, { place: placeWithoutReplacing, retained: true, attempt: (step) => retryWhenBusy(step) });
    return ok({ path });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    if (code(error) === 'EEXIST') return exists();
    return failedWith('The file could not be written', error);
  }
}
