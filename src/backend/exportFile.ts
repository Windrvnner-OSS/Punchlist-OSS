import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fail, failedWith, invalid, notFound, ok } from '../domain/result';
import type { FileSystem } from '../ports';

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const exists = () => fail({ kind: 'conflict', message: 'The destination file already exists' });
const changedWhileWriting = () => Object.assign(new Error('changed'), { code: 'ECHANGED' });
const changed = () => fail({
  kind: 'conflict', message: 'The destination file changed while the memo was made',
});
const missing = () => fail(notFound('The destination folder does not exist'));

const stampOf = (file: { dev: number; ino: number; size: number; mtimeMs: number }) =>
  `${file.dev}/${file.ino}/${file.size}/${file.mtimeMs}`;

export const checkExportPath: NonNullable<FileSystem['checkPath']> = async (path, { replace }) => {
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
    if (!target) return ok({ stamp: '' });
    if (!replace) return exists();
    if (!target.isFile()) return fail(invalid('The destination is not a file'));
    if (!(target.mode & 0o222)) return fail(invalid('The destination file is read-only'));
    await access(path, constants.W_OK);
    return ok({ stamp: stampOf(target) });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    return failedWith('The destination cannot be written', error);
  }
};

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

async function replaceFile(path: string, bytes: Uint8Array, mode: number, stamp?: string) {
  const temporary = join(dirname(path), `.punchlist-${randomUUID()}.tmp`);
  await writeExclusive(temporary, bytes);
  try {
    await chmod(temporary, mode & 0o7777);   // the replaced file keeps its permissions
    // a save made while the temporary file was written must not be replaced
    if (stamp !== undefined && stampOf(await lstat(path)) !== stamp) throw changedWhileWriting();
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

export const writeFileAtPath: NonNullable<FileSystem['writePath']> = async (path, bytes, options) => {
  const checked = await checkExportPath(path, options);
  if (!checked.ok) return checked;
  if (options.stamp !== undefined && options.stamp !== checked.value.stamp) {
    return changed();
  }
  try {
    if (options.replace) await replaceFile(path, bytes, (await lstat(path).catch(() => null))?.mode ?? 0o644, options.stamp);
    else await writeExclusive(path, bytes);
    return ok({ path });
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return missing();
    if (code(error) === 'EEXIST' && !options.replace) return exists();
    if (code(error) === 'ECHANGED') return changed();
    return failedWith('The file could not be written', error);
  }
};
