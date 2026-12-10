import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { windowsPath } from '../domain/sheets';
import { noted } from '../ports/errorNotes';
import { copyWithoutReplacing, fileClaimAt, placeWithoutReplacing } from './temporaryFile.mjs';

const busyCodes = ['EBUSY', 'EPERM', 'EACCES'] as const;

/** Only a refusal before claiming the live name is safe to retry as a busy save. */
function publishLog(source: string, at: string, retainStage?: (error: unknown) => void): boolean {
  let created = false;
  try {
    placeWithoutReplacing(source, at, undefined, {
      keepPartial: true,
      created: () => { created = true; },
      failedClaim: (claim, bytes) => removeFailedCopy(at, claim, bytes),
    });
    return true;
  } catch (error) {
    if (created) {
      retainStage?.(error);
      if (isKind(error, 'COPY_CLAIM_LOST')) return false;
      throw error;
    }
    expected(error, 'EEXIST', ...busyCodes);
    return false;
  }
}

/** Restore an independent copy so an in-place edit cannot change the retained source through a hard link. */
export function restoreWorkingLog(aside: string, at: string): boolean {
  let created = false;
  try {
    copyWithoutReplacing(aside, at, {
      keepPartial: true,
      write: writeLogBytes,
      created: () => { created = true; },
      failedClaim: (claim, bytes) => removeFailedCopy(at, claim, bytes),
    });
    return true;
  } catch (error) {
    if (isKind(error, 'COPY_CLAIM_LOST')) return false;
    if (created) throw chained(`Restoring the log from ${aside} failed`, error);
    expected(error, 'EEXIST');
    return false;
  }
}

function finishLogSave(at: string, aside: string): void {
  try {
    if (!fs.existsSync(at) && fs.existsSync(aside)) restoreWorkingLog(aside, at);
  } catch (error) {
    noted(error, `restoring the saved log at ${aside}`);
  }
}

export function moveLiveLog(at: string, aside: string): boolean {
  try {
    fs.renameSync(at, aside);
    return true;
  } catch (error) {
    expected(error, ...busyCodes, 'ENOENT');
    return false;
  }
}

export type CreatedCopy = { name: string; file: string; claim: fs.BigIntStats };

export function removeOwnedCopy(
  file: string, claim: fs.BigIntStats, matches: (bytes: Buffer) => boolean,
): void {
  try {
    if (matchesOwnedCopy(file, claim, matches)) fs.rmSync(file);
  } catch (error) {
    noted(error, `removing a Q&A working copy at ${file}`);
  }
}

/** A share can change the claimed file in place while its bytes are being read. */
function matchesOwnedCopy(file: string, claim: fs.BigIntStats, matches: (bytes: Buffer) => boolean): boolean {
  if (fileClaimAt(file, claim) !== 'same') return false;
  const before = fs.lstatSync(file, { bigint: true });
  const bytes = readWorkingBytes(file);
  if (!matches(bytes)) return false;
  const after = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return !!after && after.size === before.size && after.ctimeNs === before.ctimeNs && after.mtimeNs === before.mtimeNs
    && fileClaimAt(file, claim) === 'same';
}

function removeFailedCopy(file: string, claim: fs.BigIntStats, intended: Uint8Array): void {
  removeOwnedCopy(file, claim, (bytes) => bytes.equals(intended.subarray(0, bytes.length)));
}

function readWorkingBytes(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    return fs.readFileSync(fd);
  } finally {
    try {
      fs.closeSync(fd);
    } catch (error) {
      noted(error, `closing a Q&A working copy at ${file}`);
    }
  }
}

/**
 * writes a new file under the first free name: "<base><ext>", then "<base> (2)<ext>" and so on; never replaces one. The
 * name is claimed first, with an exclusive open: from then on the file there is this call's own (no copy is ever
 * replaced or renamed over), and a failure to claim takes nothing away (#21). The bytes go through the claimed handle,
 * and the copy counts as written only when the handle closes cleanly and the name still holds that file. A write that
 * fails part-way removes only the claimed file, if it still contains a prefix of the bytes being copied.
 */
export function createLogCopy(
  dir: string, base: string, ext: string, bytes: Uint8Array,
  write: (fd: number, bytes: Uint8Array) => void = (fd, data) => fs.writeFileSync(fd, data),
): CreatedCopy {
  for (let k = 1; ; k++) {
    const name = `${base}${k > 1 ? ` (${k})` : ''}${ext}`;
    const at = path.join(dir, name);
    let fd: number;
    try {
      fd = fs.openSync(at, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && k <= 99) continue;
      throw error;   // nothing was claimed, so nothing is taken away
    }
    let mine: fs.BigIntStats | undefined;
    try {
      mine = fs.fstatSync(fd, { bigint: true });
      write(fd, bytes);
      fs.fsyncSync(fd);
      const open = fd;
      fd = -1;   // a closed handle's number may be given to another file: it is never used again
      fs.closeSync(open);
      if (fileClaimAt(at, mine) === 'other') throw new Error('Another file took the name of the copy being written');
      return { name, file: at, claim: mine };
    } catch (error) {
      if (fd >= 0) {
        const open = fd;
        fd = -1;
        try {
          fs.closeSync(open);
        } catch (closeError) {
          noted(closeError, `closing a failed archive copy at ${at}`);
        }
      }
      const source = Buffer.from(bytes);
      if (mine) removeOwnedCopy(at, mine, (written) => written.equals(source.subarray(0, written.length)));
      throw error;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch (error) {
          noted(error, 'closing a file');
        }
      }
    }
  }
}
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const logHash = (file: string) => sha256(fs.readFileSync(file));

export function asideName(tmp: string, archiveName: string, hash: string): string {
  return `${tmp.slice(0, -4)}.${sha256(Buffer.from(archiveName))}.${hash}.old`;
}

export function checkedLog(at: string, was: string): Buffer | undefined {
  try {
    const bytes = fs.readFileSync(at);
    return sha256(bytes) === was ? bytes : undefined;
  } catch (error) {
    expected(error, 'ENOENT');
    return undefined;
  }
}

/** Flush the staged output through its exclusive handle before it can be published. */
export function stageLog(dir: string, id: string, bytes: Uint8Array): CreatedCopy {
  return createLogCopy(dir, id, '.tmp', bytes, writeLogBytes);
}

function writeLogBytes(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('The Q&A workbook write did not make progress');
    offset += written;
  }
}

// Tie each working file to the full original filename, extension included, the way the app tells two files apart
// (case does not matter on Windows), while keeping the name byte-bounded (#278).
export const workingPrefix = (file: string) => `~qa-log-${sha256(Buffer.from(windowsPath(file)))}.`;
export const workingId = (file: string) => `${workingPrefix(file)}${randomBytes(4).toString('hex')}`;

export type LogSave = { status: 'written'; archive: string } | { status: 'later'; by?: string };

export type MovedLog = {
  at: string;
  aside: string;
  claim: fs.BigIntStats;
  tmp: string;
  stage: CreatedCopy;
  outputHash: string;
  retainStage: (error: unknown) => void;
  hash: string;
};

export function recoverAfterArchiveFailure({ at, aside, claim, hash }: MovedLog): void {
  try {
    if (fs.existsSync(at)) return;
    const moved = logHash(aside);
    if (restoreWorkingLog(aside, at) && moved !== hash && checkedLog(at, moved)) {
      removeArchivedAside(aside, claim, moved);
    }
  } catch (error) {
    noted(error, `restoring the Q&A workbook from ${aside}`);
  }
}

export function removeArchivedAside(aside: string, claim: fs.BigIntStats, hash: string): void {
  removeOwnedCopy(aside, claim, (bytes) => sha256(bytes) === hash);
}

export function publishMovedLog(log: MovedLog, archive: CreatedCopy): LogSave {
  const { at, aside, claim, stage, outputHash, hash } = log;
  let published = false;
  try {
    if (!checkedLog(stage.file, outputHash)) throw new Error(`The staged Q&A workbook changed at ${stage.file}`);
    published = publishLog(stage.file, at, log.retainStage);
  } finally {
    if (!published) finishLogSave(at, aside);
    try {
      if (!published && checkedLog(at, hash)) {
        withdrawUnusedArchive(at, aside, claim, archive, hash);
      } else if (published || fs.existsSync(at)) {
        cleanArchivedAside(log, archive);
      }
    } catch (error) {
      noted(error, `settling the Q&A archive (recovery path: ${aside})`);
    }
  }
  return published ? { status: 'written', archive: archive.name } : { status: 'later' };
}

/** #278: Do not mark an interrupted publication's work file archived while it might still restore the live name. */
function cleanArchivedAside({ aside, claim, hash, tmp }: MovedLog, archive: CreatedCopy): void {
  const archiveMatches = () => matchesOwnedCopy(archive.file, archive.claim, (bytes) => sha256(bytes) === hash);
  removeOwnedCopy(aside, claim, (bytes) => sha256(bytes) === hash && archiveMatches());
  if (fileClaimAt(aside, claim) !== 'same') return;
  const named = asideName(tmp, archive.name, hash);
  if (archiveMatches() && !fs.existsSync(named)) fs.renameSync(aside, named);
}

/**
 * #278: A rejected publication needs no dated archive if the original was restored. Move the redundant copy
 * to a free recovery name first, then check what actually moved. A peer's replacement is never discarded.
 */
function withdrawUnusedArchive(
  at: string, aside: string, claim: fs.BigIntStats, archive: CreatedCopy, hash: string,
): void {
  const id = workingId(path.basename(at));
  const withdrawn = asideName(path.join(path.dirname(at), `${id}.tmp`), archive.name, hash);
  try {
    if (fileClaimAt(archive.file, archive.claim) !== 'same' || !checkedLog(archive.file, hash)) return;
    fs.renameSync(archive.file, withdrawn);
    const ours = fileClaimAt(withdrawn, archive.claim) === 'same' && !!checkedLog(withdrawn, hash);
    if (ours && checkedLog(at, hash)) {
      removeArchivedAside(withdrawn, archive.claim, hash);
      return;
    }
    if (publishLog(withdrawn, archive.file) && checkedLog(archive.file, hash)) {
      removeArchivedAside(aside, claim, hash);
    }
    if (ours && (checkedLog(archive.file, hash) || checkedLog(aside, hash))) {
      removeArchivedAside(withdrawn, archive.claim, hash);
    }
  } catch (error) {
    noted(error, `withdrawing an unused Q&A archive (recovery path: ${withdrawn})`);
    if (checkedLog(aside, hash)) removeArchivedAside(withdrawn, archive.claim, hash);
  }
}
