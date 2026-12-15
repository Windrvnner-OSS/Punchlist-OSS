import fs from 'node:fs';
import path from 'node:path';
import { chained, copiedFields, expected, isKind } from '../domain/errors';
import { sha256 as hashBytes } from '../domain/sha256';
import type { LockIdentity } from './qaLogEditLock';
import { logCopyReceipt, publishRecovery } from './qaLogReceipts';
export { workingId, workingPrefix } from './qaLogReceipts';
import { noted } from '../ports/errorNotes';
import type { LogLater } from '../ports/qaLogs';
import { movedWorkbooksIn } from './qaLogWorkbookRecovery';
import {
  copyWithoutReplacing, fileClaimAt, guardMovedFile, isolateClaim, makeStagingFolder, moveThenCheck,
  placeWithoutReplacing, retainClaimIn,
} from './temporaryFile.mjs';

const busyCodes = ['EBUSY', 'EPERM', 'EACCES'] as const;

/** Only a refusal before claiming the live name is safe to retry as a busy save. */
function publishLog(
  source: string, at: string, outputHash: string, originalHash: string, retainStage: (error: unknown) => void,
): boolean {
  let created = false;
  const receipt = logCopyReceipt(at, source, outputHash, { original: originalHash });
  try {
    placeWithoutReplacing(source, at, undefined, {
      beforeCopy: receipt.start,
      independent: true,
      verifyClaim: true,
      created: () => { created = true; },
    });
  } catch (error) {
    finishPublicationReceipt(receipt, error, retainStage);
    if (created || (error as { copyUnsettled?: boolean })?.copyUnsettled) {
      retainStage(chained(`Exclusive publication failed at ${at}`, error));
      if (isKind(error, 'COPY_CLAIM_LOST')) return false;
      throw error;
    }
    expected(error, 'EEXIST', ...busyCodes);
    // A busy or refused name is retried later; its code stays in the failure log.
    noted(error, `publishing ${at} was refused`);
    return false;
  }
  finishPublicationReceipt(receipt, undefined, retainStage);
  return true;
}

function finishPublicationReceipt(
  receipt: ReturnType<typeof logCopyReceipt>, publicationError?: unknown, retainStage?: (error: unknown) => void,
): void {
  try {
    receipt.finish(publicationError);
  } catch (error) {
    const failure = publicationError
      ? new AggregateError([publicationError, error], `${publicationError}; ${error}`, { cause: error })
      : error;
    retainStage?.(failure);
    throw failure;
  }
}

/**
 * Restore an independent copy so an in-place edit cannot change the retained source through a hard link. At the live
 * name, `identity` tells our own lock files from another editor's (#2451).
 */
export function restoreWorkingLog(aside: string, at: string, live = false, identity?: LockIdentity): boolean {
  if (live) return restoreAtLiveName(aside, at, identity);
  try {
    copyWithoutReplacing(aside, at, { verifyClaim: true, cleanFailure: true, write: writeLogBytes });
    return true;
  } catch (error) {
    expected(error, 'EEXIST', 'COPY_CLAIM_LOST');
    return false;
  }
}

function restoreAtLiveName(aside: string, at: string, identity?: LockIdentity): boolean {
  const hash = logHash(aside);
  const receipt = logCopyReceipt(at, aside, hash, { recovery: true });
  receipt.start();
  const context = `Restoring the log from ${aside} failed at ${at}`;
  const restored = publishRecovery(at, aside, hash, context, identity, writeLogBytes);
  // #2451: A refused restore keeps its pending receipt, the recovery intent that lets a later read restore it.
  if (restored) receipt.finish();
  return restored;
}

function finishLogSave(at: string, aside: string, identity?: LockIdentity): boolean {
  return !fs.existsSync(at) && fs.existsSync(aside) && restoreWorkingLog(aside, at, true, identity);
}

/**
 * Move the live workbook aside. 'busy': another program holds it (a sharing violation, EBUSY), as the probe before
 * the move would have found had it opened a moment later (#2451).
 */
export function moveLiveLog(at: string, aside: string): 'moved' | 'refused' | 'busy' | 'defer' {
  try {
    return moveThenCheck(at, aside) ? 'moved' : 'defer';
  } catch (error) {
    expected(error, ...busyCodes, 'ENOENT');
    // The live name was refused; the code stays in the failure log.
    noted(error, `moving ${at} aside was refused`);
    return isKind(error, 'EBUSY') ? 'busy' : 'refused';
  }
}

/**
 * A save whose move of the live workbook was refused. Archive only if a peer displaced the checked bytes (a
 * conflict). #2451: unchanged bytes another program holds (EBUSY) are busy, named by `busy` when a lock file names
 * someone.
 */
export function refusedMove(
  moved: 'refused' | 'busy', log: { at: string; hash: string }, fileArchive: (displaced: boolean) => unknown,
  busy: () => LogSave | undefined,
): LogSave {
  if (!checkedLog(log.at, log.hash)) fileArchive(true);
  else if (moved === 'busy') return busy() ?? { status: 'later', reason: 'busy' };
  return { status: 'later', reason: 'conflict' };
}

export type CreatedCopy = { name: string; file: string; claim: fs.BigIntStats };

/** #21: Claim a free name without replacing a file. A failed shared copy is never unlinked by name. */
export function createLogCopy(
  dir: string, base: string, ext: string, bytes: Uint8Array,
  write: (fd: number, bytes: Uint8Array) => void = fs.writeFileSync,
): CreatedCopy {
  for (let index = 1; ; index++) {
    const name = `${base}${index > 1 ? ` (${index})` : ''}${ext}`;
    const at = path.join(dir, name);
    let fd: number;
    try {
      fd = fs.openSync(at, 'wx');
    } catch (error) {
      if (isKind(error, 'EEXIST') && index <= 99) continue;
      throw archiveOpenFailure(at, error);
    }
    const claim = writeClaimedLog(fd, at, bytes, write);
    return { name, file: at, claim };
  }
}

/** A failed open that leaves a file may have lost the share's acknowledgment. Never assume it is ours. */
function archiveOpenFailure(at: string, error: unknown): unknown {
  if (!isKind(error, ...busyCodes)) return error;
  try {
    if (fs.lstatSync(at, { throwIfNoEntry: false })) return error;
  } catch (inspection) {
    throw chained(`Could not inspect the refused archive name ${at}: ${inspection}`, error);
  }
  return Object.assign(chained(`The exclusive workbook copy could not be opened at ${at}`, error), {
    exclusiveOpenRefused: true,
  });
}

function writeClaimedLog(
  fd: number, at: string, bytes: Uint8Array, write: (fd: number, bytes: Uint8Array) => void,
): fs.BigIntStats {
  let closing = false;
  let claim: fs.BigIntStats | undefined;
  try {
    claim = fs.fstatSync(fd, { bigint: true });
    write(fd, bytes);
    fs.fsyncSync(fd);
    closing = true;
    fs.closeSync(fd);
    if (fileClaimAt(at, claim) === 'other') throw new Error('Another file took the name of the copy being written');
    return claim;
  } catch (error) {
    if (!closing) {
      try {
        fs.closeSync(fd);
      } catch (closeError) {
        noted(closeError, `closing a failed Q&A copy at ${at}`);
      }
    }
    if (claim) {
      try {
        const intended = Buffer.from(bytes);
        isolateClaim(at, claim, (written) => written.equals(intended.subarray(0, written.length)));
      } catch (cleanup) {
        noted(cleanup, `isolating a failed Q&A copy at ${at}`);
      }
    }
    throw error;
  }
}
export const sha256 = (bytes: Uint8Array) => hashBytes(bytes);
export const logHash = (file: string) => sha256(fs.readFileSync(file));

export function asideName(tmp: string, archiveName: string, hash: string): string {
  return `${tmp.slice(0, -4)}.${sha256(Buffer.from(archiveName))}.${hash}.old`;
}

export function checkedLog(at: string, was: string): Buffer | undefined {
  const bytes = readLiveLog(at);
  return bytes && sha256(bytes) === was ? bytes : undefined;
}

export function readLiveLog(at: string): Buffer | undefined {
  try {
    return fs.readFileSync(at);
  } catch (error) {
    expected(error, 'ENOENT');
    return undefined;
  }
}

/** #278: Only unpublished app output lives in this exclusive directory, never a shared recovery workbook. */
export function stageLog(dir: string, id: string, bytes: Uint8Array): CreatedCopy {
  const working = makeStagingFolder(dir, undefined, { retained: true });
  try {
    return createLogCopy(working, id, '.tmp', bytes, writeLogBytes);
  } catch (error) {
    removeStagedLog(path.join(working, `${id}.tmp`));
    throw error;
  }
}

export function removeStagedLog(file: string): void {
  try {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(path.dirname(file));
  } catch (error) {
    noted(error, `removing a private Q&A working copy at ${file}`);
  }
}

function writeLogBytes(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('The Q&A workbook write did not make progress');
    offset += written;
  }
}

export type LogSave = { status: 'written'; archive: string } | LogLater;

export type MovedLog = {
  at: string;
  aside: string;
  asideClaim?: fs.BigIntStats;
  stage: CreatedCopy;
  outputHash: string;
  retainStage: (error: unknown) => void;
  hash: string;
  /** #2451: The lock identity of the save, so a put-back passes its own lock files. */
  identity?: LockIdentity;
};

/** #278: Restore this save's aside immediately on failure, without the orphan-recovery age gate. */
export function guardMovedLog(log: MovedLog, settle: () => LogSave): LogSave {
  const { at, aside, stage } = log;
  return guardMovedFile(settle, () => finishLogSave(at, aside, log.identity), (error, restored, failedRestore) => {
    // An archive open refused before claiming a name can be retried once the original is live again.
    if (restored && (error as { exclusiveOpenRefused?: boolean } | null)?.exclusiveOpenRefused === true) {
      noted(error, `deferring the Q&A workbook update at ${at}`);
      return { status: 'later', reason: 'conflict' };
    }
    const detail = error instanceof Error ? error.message : String(error);
    const message = `${detail}. The moved workbook remains at ${aside} and the staged update at ${stage.file}`;
    const failure = failedRestore
      ? new AggregateError([error, failedRestore.recovery], message, { cause: error })
      : chained(message, error);
    if (failedRestore) Object.assign(failure, copiedFields(error));
    log.retainStage(failure);
    throw failure;
  });
}

export function publishMovedLog(log: MovedLog, archive: CreatedCopy): LogSave {
  const { at, aside, stage, outputHash } = log;
  if (!checkedLog(stage.file, outputHash)) throw new Error(`The staged Q&A workbook changed at ${stage.file}`);
  const published = publishLog(stage.file, at, outputHash, log.hash, (error) => {
    log.retainStage(chained(`The replaced workbook remains at ${aside} and ${archive.file}`, error));
  });
  if (published) return { status: 'written', archive: archive.name };
  finishLogSave(at, aside, log.identity);
  return { status: 'later', reason: 'conflict' };
}

/** #278: Tidy this save's aside only while the dated copy still holds its exact bytes. */
export function tidyArchivedAside(log: MovedLog, archive: CreatedCopy): void {
  const { aside, asideClaim, hash } = log;
  const verified = () => verifiedArchive(archive, hash);
  try {
    if (!verified()) return;
    if (asideClaim && fileClaimAt(aside, asideClaim) === 'same' && checkedLog(aside, hash)) {
      const name = asideName(log.stage.name, archive.name, hash);
      retainArchivedWorkbook(aside, asideClaim, archive, name, (bytes) => sha256(bytes) === hash && verified());
    }
  } catch (error) {
    noted(error, `tidying the archived Q&A workbook at ${aside}`);
  }
}

function retainArchivedWorkbook(
  aside: string, claim: fs.BigIntStats, archive: CreatedCopy, name: string, matches: (bytes: Buffer) => boolean,
): void {
  const recovery = movedWorkbooksIn(path.dirname(archive.file));
  fs.mkdirSync(recovery, { recursive: true });
  if (!fs.lstatSync(recovery).isDirectory()) throw new Error(`Not a workbook recovery folder: ${recovery}`);
  // The dated snapshot is independent. A peer with an earlier handle can still write to the original inode.
  retainClaimIn(aside, claim, matches, recovery, name);
}

function verifiedArchive(archive: CreatedCopy, hash: string): boolean {
  const before = fs.lstatSync(archive.file, { bigint: true, throwIfNoEntry: false });
  if (!before || fileClaimAt(archive.file, archive.claim) !== 'same' || !checkedLog(archive.file, hash)) return false;
  const after = fs.lstatSync(archive.file, { bigint: true, throwIfNoEntry: false });
  return after?.isFile() === true && after.ctimeNs === before.ctimeNs && after.mtimeNs === before.mtimeNs
    && after.size === before.size && fileClaimAt(archive.file, archive.claim) === 'same';
}
