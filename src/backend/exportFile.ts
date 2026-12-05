import { constants } from 'node:fs';
import { access, lstat, open, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { fail, failedWith, invalid, notFound, ok } from '../domain/result';
import type { FileSystem } from '../ports';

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

/** Create the file exclusively, so a file that appeared since the check is never overwritten. */
async function writeExclusive(path: string, bytes: Uint8Array) {
  const handle = await open(path, 'wx');
  try {
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

export const writeFileAtPath: NonNullable<FileSystem['writePath']> = async (path, bytes) => {
  const checked = await checkExportPath(path);
  if (!checked.ok) return checked;
  try {
    await writeExclusive(path, bytes);
    return ok({ path });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    if (code(error) === 'EEXIST') return exists();
    return failedWith('The file could not be written', error);
  }
};
