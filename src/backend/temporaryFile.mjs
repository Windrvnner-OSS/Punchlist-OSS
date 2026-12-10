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
export function replaceFile(target, data, { place = fs.renameSync, attempt = (step) => step(),
  mode, stage = target } = {}) {
  const temporary = temporaryFileName(stage);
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
 * written into it and flushed. On such a disk a stop midway can leave a partial file, but never over someone else's
 * file. Only a name this call created is removed again if the write or flush fails. The optional mode
 * applies to the exclusive copy; a link retains the source file's mode.
 */
export function placeWithoutReplacing(temporary, target, mode, options = {}) {
  let linkError;
  try {
    fs.linkSync(temporary, target);
    return;
  } catch (error) {
    if (error?.code === 'EEXIST') throw error;
    linkError = error;
  }
  try {
    copyWithoutReplacing(temporary, target, { mode, ...options });
  } catch (error) {
    throw Object.assign(error, { cause: linkError });
  }
}

/**
 * Copy a staged file to an exclusive destination. Shared replay keeps a failed copy as evidence.
 * The created callback runs after exclusive creation, before any bytes can become visible.
 * A failedClaim handler verifies the destination's identity before close and receives the attempted bytes for cleanup.
 */
export function copyWithoutReplacing(
  temporary, target,
  { created, keepPartial, stoppedShort, retainUnflushed, mode, write = fs.writeFileSync, failedClaim } = {},
) {
  const fd = fs.openSync(target, 'wx', mode);
  let claimed;
  let intended = Buffer.alloc(0);
  const writeSnapshot = failedClaim ? (handle, bytes) => {
    intended = bytes;
    write(handle, bytes);
  } : write;
  try {
    if (!keepPartial || failedClaim) claimed = measureCopy(fd);
    writeExclusiveCopy(fd, temporary, created, stoppedShort, writeSnapshot);
    flushExclusiveCopy(fd, retainUnflushed);
    if (failedClaim && claimed) verifyCopyClaim(fd, target, claimed);
    fs.closeSync(fd);
  } catch (error) {
    if (failedClaim && claimed) failedClaim(claimed, intended);
    if (!keepPartial) {
      try {
        if (claimed && fileClaimAt(target, claimed) === 'same') fs.rmSync(target, { force: true });
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Could not copy or clean up the exclusive file', { cause: error });
      }
    }
    throw error;
  }
}

/** Some shares cannot identify the file at a claimed name. Treat that as unverified. */
export function fileClaimAt(target, claimed) {
  if (claimed.ino === 0n || claimed.birthtimeNs === 0n) return 'unknown';
  const now = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const same = now?.ino === claimed.ino && now.dev === claimed.dev && now.birthtimeNs === claimed.birthtimeNs;
  return same ? 'same' : 'other';
}

function verifyCopyClaim(fd, target, claimed) {
  try {
    if (fileClaimAt(target, claimed) === 'other') {
      throw Object.assign(new Error('Another file took the name being written'), { code: 'COPY_CLAIM_LOST' });
    }
  } catch (error) {
    closeCopy(fd, error);
    throw error;
  }
}

function measureCopy(fd) {
  try {
    return fs.fstatSync(fd, { bigint: true });
  } catch (error) {
    closeCopy(fd, error);
    throw error;
  }
}

function writeExclusiveCopy(fd, temporary, created, stoppedShort, write) {
  let shortLength;
  try {
    created?.();
    shortLength = 0;
    const bytes = fs.readFileSync(temporary);
    shortLength = undefined;
    try {
      write(fd, bytes);
    } catch (error) {
      if (stoppedShort) shortLength = shortWriteLength(fd, bytes.length, error);
      throw error;
    }
  } catch (error) {
    closeCopy(fd, error);
    if (shortLength !== undefined) stoppedShort?.(shortLength);
    throw error;
  }
}

function flushExclusiveCopy(fd, retainUnflushed) {
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (retainUnflushed) retainUnflushed(fd);
    else closeCopy(fd, error);
    throw error;
  }
}

function closeCopy(fd, failure) {
  try {
    fs.closeSync(fd);
  } catch (error) {
    throw new AggregateError([failure, error], 'Could not finish or close the exclusive copy', { cause: failure });
  }
}

function shortWriteLength(fd, length, failure) {
  try {
    const size = fs.fstatSync(fd).size;
    return size < length ? size : undefined;
  } catch (error) {
    throw new AggregateError([failure, error], 'Could not measure the failed copy', { cause: failure });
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
