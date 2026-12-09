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

/** The longest a file name may be on the file systems the app runs on (bytes on Linux, characters on Windows). */
const NAME_LIMIT = 255;

/** `text` cut to at most `bytes` bytes of UTF-8, never inside a character. */
function cutToBytes(text, bytes) {
  let kept = '';
  for (const character of text) {
    if (Buffer.byteLength(kept + character) > bytes) break;
    kept += character;
  }
  return kept;
}

/**
 * Make a unique working filename in the target's folder, keeping the requested suffix. It starts with the target's
 * own name (cut when the whole would pass the name limit, so a target with a very long name still has room for it) and
 * carries the pid of the process that made it, so that the next start can tell when that process is gone
 * (`leftovers.ts`).
 */
export function temporaryFileName(target, extension = '.tmp') {
  const ending = `.${process.pid}-${randomUUID()}${extension}`;
  const base = cutToBytes(path.basename(target), NAME_LIMIT - Buffer.byteLength(ending));
  return path.join(path.dirname(target), `${base}${ending}`);
}

/**
 * Where a working file that could not be removed is reported. This file runs before TypeScript is loaded (the Vitest
 * config reaches it), so it cannot use the app's error sink directly: it reports as a process warning until the app
 * installs the sink (`reportWorkingFilesTo`, from composeBackend).
 */
const warnAboutWorkingFile = (error) => {
  process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
    code: 'PUNCHLIST_WORKING_FILE_KEPT',
  });
};
let reportWorkingFile = warnAboutWorkingFile;

export function reportWorkingFilesTo(report = warnAboutWorkingFile) {
  reportWorkingFile = report;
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
    } catch (error) {
      // The working file may be held too. The saved result stands, so the failure is reported, not thrown.
      reportWorkingFile(error);
    }
  }
}

/**
 * Place a finished working file at a name nothing holds, never replacing anything: it is linked there, and where that
 * fails for any reason but the name being taken (FAT, exFAT and some network shares cannot link), the name is created
 * exclusively (an existing file fails with EEXIST, so another file is never replaced) and the finished file is
 * written into it. On such a disk a stop in the middle of the write can leave a part of the file, but never over
 * someone else's file; only a name this call created is removed again if the write fails.
 */
export function placeWithoutReplacing(temporary, target) {
  let linkError;
  try {
    fs.linkSync(temporary, target);
    return;
  } catch (error) {
    if (error?.code === 'EEXIST') throw error;
    linkError = error;
  }
  let created;
  try {
    created = fs.openSync(target, 'wx');
  } catch (error) {
    throw Object.assign(error, { cause: linkError });
  }
  try {
    fs.writeFileSync(created, fs.readFileSync(temporary));
    fs.closeSync(created);
  } catch (error) {
    fs.closeSync(created);
    fs.rmSync(target, { force: true });
    throw Object.assign(error, { cause: linkError });
  }
}

/**
 * A folder for working copies, made inside `parent` and named after the process that made it, so that the next
 * start can tell it was left behind by a process that is gone (`leftovers.ts`). `owner` names the install when
 * `parent` is the shared folder, where other PCs' folders are never touched.
 */
export function makeStagingFolder(parent, owner = '') {
  if (owner) fs.mkdirSync(parent, { recursive: true });
  else makePrivateFolder(parent);
  return fs.mkdtempSync(path.join(parent, `punchlist-staging-${owner ? `${owner}.` : ''}${process.pid}-`));
}
