import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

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
