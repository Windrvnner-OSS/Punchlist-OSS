import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { fail, failedWith, invalid, notFound, ok } from '../domain/result';
import { noted } from '../ports/errorNotes';
import type { FileSystem } from '../ports';
import { retryWhenBusy } from './nodeFolder';
import { placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const exists = () => fail({ kind: 'conflict', message: 'The destination file already exists' });
const missing = () => fail(notFound('The destination folder does not exist'));

/** A destination is usable when it is a full path in a writable folder and nothing is there: nothing is replaced. */
export const checkExportPath: NonNullable<FileSystem['checkPath']> = async (path) => {
  if (!isAbsolute(path)) return fail(invalid('Give the full path of the destination file'));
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
};

export const writeFileAtPath: NonNullable<FileSystem['writePath']> = async (path, bytes) => {
  const checked = await checkExportPath(path);
  if (!checked.ok) return checked;
  try {
    // A working file beside the destination is placed without replacing anything, so a stop part way leaves no
    // half-written file under the final name. A stop can leave the working file itself beside the destination.
    const place = (temporary: string, target: string) =>
      placeWithoutReplacing(temporary, target, (error) => noted(error, 'linking an export file'));
    replaceFile(path, bytes, { place, attempt: (step) => retryWhenBusy(step) });
    return ok({ path });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    if (code(error) === 'EEXIST') return exists();
    return failedWith('The file could not be written', error);
  }
};
