import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The permissions of the app's own folders and files: the owner only (Windows applies the folder's own rules). */
export const PRIVATE_FOLDER_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Make a folder, and any missing folder above it, readable by its owner only. An existing folder is left as it is. */
export function makePrivateFolder(folder) {
  fs.mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER_MODE });
}

/** Make a unique working filename beside the target, keeping the requested suffix. */
export function temporaryFileName(target, extension = '.tmp') {
  return `${target}.${process.pid}-${randomUUID()}${extension}`;
}

/** Flush a unique working file beside the target before placing it there (#213, #217). */
export function replaceFile(target, data, { place = fs.renameSync, attempt = (step) => step(), mode } = {}) {
  const temporary = temporaryFileName(target);
  try {
    attempt(() => fs.writeFileSync(temporary, data, { flush: true, mode }));
    attempt(() => place(temporary, target));
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch { /* The working file may be held too. Keep the original result. */ }
  }
}

/** What a file system answers when it cannot make a hard link (FAT, exFAT and some network shares). */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

/**
 * Place a finished working file at a name nothing holds, never replacing anything: it is linked there, or where the
 * file system cannot link, the name is first claimed with an empty file (an existing file fails the claim with EEXIST)
 * and the working file is moved over the claim. The claim is given up only if that move fails.
 */
export function placeWithoutReplacing(temporary, target) {
  try {
    fs.linkSync(temporary, target);
    return;
  } catch (error) {
    if (!NO_HARD_LINKS.has(error?.code)) throw error;
  }
  fs.closeSync(fs.openSync(target, 'wx'));
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(target, { force: true });
    throw error;
  }
}

/**
 * A folder for working copies, made inside `parent` and named after the process that made it, so that the next start can
 * tell it was left behind by a process that is gone (`leftovers.ts`). `owner` names the install when `parent` is the
 * shared folder, where other PCs' folders are never touched.
 */
export function makeStagingFolder(parent, owner = '') {
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, `punchlist-staging-${owner ? `${owner}.` : ''}${process.pid}-`));
}
