import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The permissions of the app's own folders and files: the owner only (Windows applies the folder's own rules). */
const PRIVATE_FOLDER_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Make a folder, and any missing folder above it, readable by its owner only. An existing folder is left as it is. */
export function makePrivateFolder(folder) {
  fs.mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER_MODE });
}

/** The longest a file name may be on the file systems the app runs on (bytes on Linux, characters on Windows). */
const NAME_LIMIT = 255;

/** `text` cut to at most `bytes` bytes of UTF-8, never inside a character. */
export function cutToBytes(text, bytes) {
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

const RETAINED_STAGING_PREFIX = '~punchlist-retained-stage-';

export const isRetainedStagingFolder = (name) => name.startsWith(RETAINED_STAGING_PREFIX);

/** Flush a unique working file beside the target before placing it there (#213, #217). */
export function replaceFile(target, data, { place = fs.renameSync, attempt = (step) => step(),
  mode, stage = target, retained = false } = {}) {
  withStagedFile(target, (working) => fs.writeFileSync(working, data, { flush: true, mode }), {
    place, attempt, stage, retained,
  });
}

function withStagedFile(target, prepare, { place, attempt = (step) => step(), stage = target, retained = false }) {
  const working = stagingInExistingFolder(path.dirname(stage), '', retained);
  const temporary = temporaryFileName(path.join(working, path.basename(stage)));
  let unsettled;
  try {
    attempt(() => prepare(temporary));
    attempt(() => {
      if (unsettled) throw unsettled;
      try {
        place(temporary, target);
      } catch (error) {
        if (error?.workingFileKept === true) {
          unsettled = error;
          reportWorkingFile(error);
        }
        throw error;
      }
    });
  } finally {
    try {
      if (!unsettled) {
        fs.rmSync(temporary, { force: true });
        fs.rmdirSync(working);
      }
    } catch (error) {
      // The working file may be held too. The saved result stands, so the failure is reported, not thrown.
      reportWorkingFile(error);
    }
  }
}

/** Make a separate inode before publishing. Copy on disk so even a large displaced file can be restored. */
function linkSnapshot(source, target, mode) {
  withStagedFile(target, (working) => {
    fs.copyFileSync(source, working, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(working, mode | PRIVATE_FILE_MODE);
    const fd = fs.openSync(working, 'r+');
    try {
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } catch (error) {
      closeCopy(fd, error);
      throw error;
    }
    fs.closeSync(fd);
  }, { place: fs.linkSync });
}

/**
 * Place a finished working file at a name nothing holds, never replacing anything: it is linked there, and where that
 * fails for any reason but the name being taken (FAT, exFAT and some network shares cannot link), the name is created
 * exclusively (an existing file fails with EEXIST, so another file is never replaced) and the finished file is
 * written into it and flushed. On such a disk a stop midway can leave a partial file, but never over someone else's
 * file. Failed copies are isolated before cleanup, never unlinked at the public name. The optional mode
 * applies to the exclusive copy; a link retains the source file's mode.
 */
export function placeWithoutReplacing(temporary, target, mode, options = {}) {
  let linkError;
  let copyMode = mode;
  try {
    if (options.independent) {
      const sourceMode = fs.statSync(temporary).mode & 0o777;
      copyMode ??= sourceMode;
      linkSnapshot(temporary, target, sourceMode);
    } else {
      fs.linkSync(temporary, target);
    }
    return;
  } catch (error) {
    if (error?.code === 'EEXIST') throw error;
    linkError = error;
    options.reportLinkFailure?.(error);
  }
  try {
    options.beforeCopy?.();
    copyWithoutReplacing(temporary, target, { cleanFailure: true, mode: copyMode, ...options });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = new AggregateError([error, linkError], message, { cause: linkError });
    throw Object.assign(failure, {
      code: error?.code, workingFileKept: error?.workingFileKept, copyUnsettled: error?.copyUnsettled,
      copyClaim: error?.copyClaim,
    });
  }
}

/** Copy through an exclusive handle. A failure never unlinks a public name. */
export function copyWithoutReplacing(
  temporary, target,
  {
    created, stoppedShort, retainUnflushed, mode, write = fs.writeFileSync, verifyClaim, cleanFailure, restoreDisplaced,
  } = {},
) {
  const fd = openExclusiveCopy(temporary, target, mode, cleanFailure);
  let claimed;
  let intended = Buffer.alloc(0);
  const writeSnapshot = cleanFailure ? (handle, bytes) => {
    intended = bytes;
    write(handle, bytes);
  } : write;
  try {
    claimed = measureCopy(fd, created, verifyClaim || cleanFailure);
    writeExclusiveCopy(fd, temporary, stoppedShort, writeSnapshot);
    flushExclusiveCopy(fd, retainUnflushed);
    fs.closeSync(fd);
    if (verifyClaim && claimed) verifyCopyClaim(target, claimed);
  } catch (error) {
    if (cleanFailure) {
      try {
        if (!claimed) throw new Error(`Could not verify the copy claimed at ${target}`, { cause: error });
        const matches = (bytes) => bytes.equals(intended.subarray(0, bytes.length));
        isolateClaim(target, claimed, matches, mode, restoreDisplaced);
      } catch (cleanup) {
        throw keepFailedCopy(temporary, claimed, error, cleanup);
      }
    }
    throw error;
  }
}

/** Report the full source and pass on the exclusive identity only while recovery is unsettled. */
function keepFailedCopy(temporary, claim, error, cleanup) {
  const primary = error instanceof Error ? error.message : String(error);
  const message = `${primary}. The full working copy was kept at ${temporary}`;
  const failure = new AggregateError([error, cleanup], message, { cause: error });
  const copyUnsettled = cleanup?.targetOccupied !== true;
  return Object.assign(failure, {
    code: error?.code, workingFileKept: true, copyUnsettled,
    copyClaim: copyUnsettled ? claim : undefined,
  });
}

/** A share can create an exclusive name and lose the acknowledgment. Do not seal that receipt. */
function openExclusiveCopy(temporary, target, mode, recover) {
  try {
    return fs.openSync(target, 'wx', mode);
  } catch (error) {
    if (!recover || error?.code === 'EEXIST') throw error;
    try {
      const refusal = ['EBUSY', 'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(error?.code);
      if (refusal && !fs.lstatSync(target, { throwIfNoEntry: false })) throw error;
    } catch (inspection) {
      if (inspection === error) throw error;
      reportWorkingFile(inspection);
    }
    const failure = new Error(
      `${error}. The claim at ${target} is unconfirmed. The full copy remains at ${temporary}`,
      { cause: error },
    );
    throw Object.assign(failure, { code: error?.code, workingFileKept: true, copyUnsettled: true });
  }
}

/** Return true on acknowledgment, or false after an error if the destination exists and the source is gone. */
export function moveThenCheck(source, destination) {
  try {
    fs.renameSync(source, destination);
    return true;
  } catch (error) {
    let moved;
    try {
      moved = fs.lstatSync(destination, { throwIfNoEntry: false })
        && !fs.lstatSync(source, { throwIfNoEntry: false });
    } catch (inspection) {
      throw new AggregateError([error, inspection], `Could not confirm the move to ${destination}`, { cause: error });
    }
    if (!moved) throw error;
    reportWorkingFile(error);
    return false;
  }
}

const RECOVERY_PREFIX = '~punchlist-recovery-';

export function isClaimRecoveryFolder(name) {
  return name.startsWith(RECOVERY_PREFIX) && /^[A-Za-z0-9]{6}$/.test(name.slice(RECOVERY_PREFIX.length));
}

/**
 * Move to an exclusive directory before testing ownership. A replacement that raced the move is put back
 * exclusively. If another writer has already taken its place, both versions survive and the retained path is reported.
 */
export function isolateClaim(target, claim, matches, mode, restoreDisplaced = true) {
  settleIsolatedClaim(target, claim, matches, { mode, restoreDisplaced });
}

/** Only call for owned artifacts whose captured bytes are still held elsewhere, or disposable metadata. */
export function discardClaim(target, claim, matches) {
  settleIsolatedClaim(target, claim, matches, { discard: true, restoreDisplaced: true });
}

/** Move a verified original to a private slot without unlinking its inode. */
export function retainClaimIn(target, claim, matches, folder, name) {
  settleIsolatedClaim(target, claim, matches, { restoreDisplaced: true, retained: { folder, name } });
}

/** A moved file stays recoverable even when settlement itself cannot inspect it. */
export function guardMovedFile(settle, restore, onFailure) {
  try {
    return settle();
  } catch (error) {
    let restored;
    try {
      restored = restore();
    } catch (recovery) {
      return onFailure(error, false, { recovery });
    }
    return onFailure(error, restored);
  }
}

function settleIsolatedClaim(target, claim, matches, { mode, restoreDisplaced, discard = false, retained }) {
  const identity = fileClaimAt(target, claim);
  if (identity === 'other') return;
  if (identity === 'unknown') throw new Error(`Could not verify the copy at ${target}; it was left untouched`);
  const parent = retained?.folder ?? path.dirname(target);
  const directory = fs.mkdtempSync(path.join(parent, RECOVERY_PREFIX));
  const name = retained?.name ?? (discard ? path.basename(target) : `captured${path.extname(target)}`);
  const isolated = path.join(directory, name);
  try {
    moveThenCheck(target, isolated);
  } catch (error) {
    removeEmptyRecovery(directory);
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const restore = () => {
    // Isolate a failed rollback as well, but never start a chain of restorations if peers keep taking the name.
    placeWithoutReplacing(isolated, target, mode, { independent: true, restoreDisplaced: false });
  };
  // Exclusive-copy cleanup can be isolating partial bytes. Only restore unverified retained artifacts.
  let restoreUnverified = discard || !!retained;
  guardMovedFile(() => {
    const owned = inspectIsolatedClaim(isolated, claim, matches);
    // Once inspected, only the settlement below decides whether this file should return to the live name.
    restoreUnverified = false;
    if (!owned) {
      if (!restoreDisplaced) throw new Error('Another replacement was caught during recovery');
      restore();
      reportWorkingFile(new Error(`A concurrent replacement at ${target} was also kept at ${isolated}`));
    } else if (discard) {
      fs.rmSync(isolated);
      removeEmptyRecovery(directory);
    } else if (!retained) {
      // A writer that opened this inode at the shared name can still write after the move. Keep the captured file.
      reportWorkingFile(new Error(`The isolated copy from ${target} remains at ${isolated}`));
    }
  }, () => {
    if (!restoreUnverified) return false;
    restore();
    return true;
  }, (error, restored, failedRestore) => {
    const message = `Could not settle ${target}; the moved file was kept at ${isolated}`;
    if (restored) {
      reportWorkingFile(error);
      reportWorkingFile(new Error(message, { cause: error }));
      return;
    }
    const failure = failedRestore
      ? new AggregateError([error, failedRestore.recovery], message, { cause: error })
      : new Error(message, { cause: error });
    throw Object.assign(failure, { targetOccupied: (failedRestore?.recovery ?? error)?.code === 'EEXIST' });
  });
}

function inspectIsolatedClaim(isolated, claim, matches) {
  try {
    return matchesIsolatedClaim(isolated, claim, matches);
  } catch (error) {
    // #2108: Retry a transient inspection failure before leaving a peer attachment displaced.
    reportWorkingFile(error);
    return matchesIsolatedClaim(isolated, claim, matches);
  }
}

function matchesIsolatedClaim(isolated, claim, matches) {
  if (fileClaimAt(isolated, claim) !== 'same') return false;
  const before = fs.lstatSync(isolated, { bigint: true });
  if (!matches(fs.readFileSync(isolated), isolated)) return false;
  const after = fs.lstatSync(isolated, { bigint: true });
  return fileClaimAt(isolated, claim) === 'same' && after.size === before.size
    && after.ctimeNs === before.ctimeNs && after.mtimeNs === before.mtimeNs;
}

function removeEmptyRecovery(directory) {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    reportWorkingFile(error);
  }
}

/** Some shares cannot identify the file at a claimed name. Treat that as unverified. */
export function fileClaimAt(target, claimed) {
  const now = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  return claimStatus(now, claimed);
}

function claimStatus(now, claimed) {
  if (claimed.ino === 0n || claimed.birthtimeNs === 0n) return 'unknown';
  const same = now?.ino === claimed.ino && now.dev === claimed.dev && now.birthtimeNs === claimed.birthtimeNs;
  return same ? 'same' : 'other';
}

function verifyCopyClaim(target, claimed) {
  const now = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  // A peer may have already moved the finished bytes into its own save. Only a different live file is a refusal.
  if (now && claimStatus(now, claimed) === 'other') {
    throw Object.assign(new Error('Another file took the name being written'), { code: 'COPY_CLAIM_LOST' });
  }
}

function measureCopy(fd, created, needsClaim) {
  try {
    created?.();
    return needsClaim ? fs.fstatSync(fd, { bigint: true }) : undefined;
  } catch (error) {
    closeCopy(fd, error);
    throw error;
  }
}

function writeExclusiveCopy(fd, temporary, stoppedShort, write) {
  let shortLength = 0;
  try {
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
 * `parent` is the shared folder, where other PCs' folders are never touched. Retained stages can hold recovery
 * work, so their names are outside the startup sweep.
 */
export function makeStagingFolder(parent, owner = '', { retained = false } = {}) {
  if (owner) fs.mkdirSync(parent, { recursive: true });
  else makePrivateFolder(parent);
  return stagingInExistingFolder(parent, owner, retained);
}

function stagingInExistingFolder(parent, owner = '', retained = false) {
  const prefix = retained ? RETAINED_STAGING_PREFIX : 'punchlist-staging-';
  return fs.mkdtempSync(path.join(parent, `${prefix}${owner ? `${owner}.` : ''}${process.pid}-`));
}
