/**
 * The folder a deal's Q&A log lives in: the log is the team's own file there, edited with or without the
 * app. Before publishing, the app moves the live log to a recoverable name on the share. It files displaced versions
 * under free dated names in the archive. A save tidies only its own proven redundant work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readZip, partText } from './zipParts';
import { expected, isKind } from '../domain/errors';
import { hasCompoundHeader, hasZipHeader, isWorkbook } from '../domain/sheets';
import { cutToBytes } from './temporaryFile.mjs';
import {
  asideName, checkedLog, createLogCopy, logHash, moveLiveLog, publishMovedLog, guardMovedLog,
  readLiveLog, removeStagedLog, restoreWorkingLog, sha256, stageLog, workingId, workingPrefix,
  tidyArchivedAside, type CreatedCopy, type LogSave, type MovedLog,
} from './qaLogPublication';
import { noted, notedUnless } from '../ports/errorNotes';
import { folderNow, RETAINED_EDIT_AGE } from './qaLogClock';
import { busyLogSave, type EditClaim, type LockIdentity } from './qaLogEditLock';
import { interruptedRestore, type LogRestore, readLogSnapshot } from './qaLogReceipts';
import { archiveIn, archiveNames, archiveOf } from './qaLogArchive';
import {
  archiveRecord, keptWork, recordArchivedBaselines, recoveredWorkbookNames, rememberArchive, type KeptWorkingFile,
} from './qaLogWorkbookRecovery';

/** The longest name most shares take, in bytes. */
const MAX_NAME = 255;

export { RETAINED_EDIT_AGE } from './qaLogClock';
export { whoHasOpen } from './qaLogEditLock';

export { sha256 } from './qaLogPublication';
export { archiveOf } from './qaLogArchive';

/** "2026-11-15 1612", in this PC's time */
function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}${p(at.getMinutes())}`;
}
/** a log's name cut short, if need be, so that it fits a file name with `rest` (a date, a name, an extension) after it */
function fit(name: string, rest: string): string {
  // Leave room for the numeric collision suffix.
  return cutToBytes(name, MAX_NAME - 6 - Buffer.byteLength(rest)).trimEnd();
}

/**
 * A save cut off between moving the log aside and putting the new version in place (the app closed, the share dropped)
 * leaves the log under its aside name and nothing at its own. Put it back, the newest if there are several. One moved aside
 * in the last minute is left alone: another PC may be saving it this moment. A minute by the folder's own clock, which
 * stamps the file, not this PC's, which may differ from it by minutes. True when the log is back. `identity` tells
 * our own lock files from another editor's (#2451).
 */
export function restoreAside(folder: string, file: string, identity?: LockIdentity): boolean {
  return pendingRestore(folder, file)?.(identity) ?? false;
}

/** #2451: The restore `restoreAside` would make now, or undefined when there is none; finding it writes nothing. */
export function pendingRestore(folder: string, file: string): LogRestore | undefined {
  const at = path.join(folder, file);
  if (fs.existsSync(at)) return undefined;
  const names = restoreFolderNames(folder);
  if (!names) return undefined;
  const interrupted = interruptedRestore(folder, file, names);
  if (interrupted) return interrupted;
  const prefix = workingPrefix(file);
  const copies = allArchiveCopies(folder, archiveNames(folder), path.extname(file));
  const candidates = names.flatMap((name) => restoreCandidate(folder, prefix, copies, name));
  candidates.sort((a, b) => b.time - a.time);
  const newest = candidates[0];
  if (!newest) return undefined;
  const now = folderNow(folder);
  if (now === null || now - newest.time < RETAINED_EDIT_AGE) return undefined;
  return (identity) => restoreWorkingLog(newest.source, at, true, identity);
}

function restoreCandidate(folder: string, prefix: string, copies: ArchiveCopy[], name: string) {
  const work = keptWork(prefix, name);
  if (work?.kind !== 'old') return [];
  const source = path.join(folder, name);
  try {
    const stat = fs.statSync(source);
    if (!stat.isFile()) return [];
    const hash = logHash(source);
    return alreadyArchived(copies, name, source, work, stat.size, hash) ? [] : [{ source, time: stat.ctimeMs }];
  } catch (error) {
    expected(error, 'ENOENT');
    return [];
  }
}

function restoreFolderNames(folder: string): string[] | undefined {
  try {
    return fs.readdirSync(folder);
  } catch (error) {
    expected(error, 'ENOENT');
    return undefined;
  }
}

/**
 * an edit kept aside: the file in the log's folder, its bytes' hash, and the archive file (full path) it was made
 * from, when one is known and it is still to be brought in
 */
export type KeptEdit = { name: string; hash: string; base: { file: string; hash: string } | null };
/**
 * A working file for this log ending in ".old", or ".kept", one already brought into the log that the
 * archive refused (settleKept): it is never merged again, only filed in the archive when it takes it; ".left" is the same,
 * with some of its changes not in the log, so that the update that files it says so
 */
type ArchiveCopy = { id: string; name: string; file: string; size: number; hash?: string };

function archiveCopies(archive: string, ext: string): ArchiveCopy[] {
  const copies: ArchiveCopy[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(archive);
  } catch (error) {
    notedUnless(error, 'listing the archive', 'ENOENT');
    return copies;   // an archive that vanished holds no copies
  }
  for (const entry of entries) {
    if (path.extname(entry).toLowerCase() !== ext.toLowerCase()) continue;
    try {
      const file = path.join(archive, entry);
      const stat = fs.statSync(file);
      if (stat.isFile()) copies.push({ id: sha256(Buffer.from(entry)), name: entry, file, size: stat.size });
    } catch (error) { noted(error, 'reading an archived copy'); /* gone meanwhile */ }
  }
  return copies;
}

function allArchiveCopies(folder: string, names: string[], ext: string): ArchiveCopy[] {
  return names.flatMap((name) => archiveCopies(path.join(folder, name), ext));
}

function readArchiveHash(file: string): string {
  try {
    return logHash(file);
  } catch (error) {
    noted(error, 'hashing an archived copy');
    return '';
  }
}

function archiveHash(copy: ArchiveCopy): string {
  return copy.hash ??= readArchiveHash(copy.file);
}

/** The same save attempt keeps its identity when an aside is renamed to .kept or .left. */
function savedMeanwhile(name: string): string {
  const id = path.basename(name, path.extname(name));
  return ` saved meanwhile [${sha256(Buffer.from(id))}]`;
}

function ownsArchivedEdit(
  copies: ArchiveCopy[], name: string, work: KeptWorkingFile, size: number, hash: string,
): boolean {
  // The batch index locates candidates. Their bytes can change while other edits are being filed.
  if (work.baseHash === hash) {
    const base = copies.some((copy) => copy.id === work.archiveId && readArchiveHash(copy.file) === hash);
    if (base) return true;
  }
  const suffix = savedMeanwhile(name);
  for (const copy of copies) {
    if (copy.size !== size) continue;
    const stem = path.basename(copy.name, path.extname(copy.name)).replace(/ \(\d+\)$/, '');
    if (stem.endsWith(suffix) && readArchiveHash(copy.file) === hash) return true;
  }
  return false;
}

function archiveKeptEdit(dir: string, file: string, workingName: string, bytes: Uint8Array, at: Date): ArchiveCopy {
  const ext = path.extname(file);
  const suffix = ` ${stamp(at)}${savedMeanwhile(workingName)}`;
  const stem = fit(path.basename(file, ext), `${suffix}${ext}`);
  const { name, file: copy } = createLogCopy(dir, `${stem}${suffix}`, ext, bytes);
  if (logHash(copy) !== sha256(bytes)) throw new Error('the archive copy differs');
  return { id: sha256(Buffer.from(name)), name, file: copy, size: bytes.length };
}

/**
 * whether `bytes` are a file of the kind `ext` names: an OpenDocument package (.ods, which names itself in "mimetype"), an
 * Office one (.xlsx, .xlsm, .xlsb), an old Office file (.xls), or none of these (.csv)
 */
const sameKind = (ext: string, b: Uint8Array) => {
  const kind = ext.toLowerCase();
  if (kind === '.xls') return hasCompoundHeader(b);
  if (kind === '.csv') return !isWorkbook(b);
  if (!hasZipHeader(b)) return false;
  // only a package that shows it is the other kind is another log's: a damaged one (cut short) is still this log's to file
  try {
    const z = readZip(b);
    if (kind === '.xlsb') return z.entries.some((entry) => entry.name === 'xl/workbook.bin');
    return kind === '.ods' ? partText(z, '[Content_Types].xml') === null : partText(z, 'mimetype') === null;
  }
  catch (error) { noted(error, 'reading the file as a zip'); return true; }
};
function findArchiveCopy(copies: ArchiveCopy[], id: string, hash: string): ArchiveCopy | undefined {
  return copies.find((copy) => copy.id === id && archiveHash(copy) === hash);
}

function recordedArchive(aside: string, copies: ArchiveCopy[], hash: string): ArchiveCopy | undefined {
  try {
    const name = fs.readFileSync(archiveRecord(aside));
    return findArchiveCopy(copies, sha256(name), hash);
  } catch (error) {
    notedUnless(error, 'reading the dated Q&A archive record', 'ENOENT');
    return undefined;
  }
}

function alreadyArchived(
  copies: ArchiveCopy[], name: string, source: string, work: KeptWorkingFile, size: number, hash: string,
): boolean {
  return !!recordedArchive(source, copies, hash) || ownsArchivedEdit(copies, name, work, size, hash);
}

function settledSibling(file: string, hash: string): boolean {
  const stem = file.slice(0, -4);
  return !!(checkedLog(`${stem}.kept`, hash) || checkedLog(`${stem}.left`, hash));
}

/**
 * The edits a save kept aside under its working name because the archive did not take a copy of them: a version of
 * the log moved aside, over a minute old by the folder's clock (another PC may be saving this moment), while the log is in
 * place, whose bytes the archive does not hold. The moved-aside name carries the identity and content hash of the copy
 * that save made before the move. If that copy cannot be verified, the kept edit is filed unmerged (#278).
 * Oldest first, so a later edit is brought in after an earlier one.
 */
export function keptEdits(
  folder: string, file: string, defer?: (delay: number) => void,
): KeptEdit[] {
  const ext = path.extname(file);
  const prefix = workingPrefix(file);
  if (!fs.existsSync(path.join(folder, file))) return [];
  let archives: string[];
  let names: { name: string; work: KeptWorkingFile }[];
  try {
    archives = archiveNames(folder);
    const recovered = archives.flatMap((name) => recoveredWorkbookNames(folder, name, prefix));
    names = fs.readdirSync(folder).concat(recovered).flatMap((name) => {
      const work = keptWork(prefix, path.basename(name));
      return work ? [{ name, work }] : [];
    });
  } catch (error) {
    noted(error, 'listing the kept edits');
    defer?.(RETAINED_EDIT_AGE); // An edit may be there; a later look finds it (#2404).
    return [];
  }
  if (!names.length) return [];
  const now = folderNow(folder);
  if (now === null) {
    defer?.(RETAINED_EDIT_AGE);
    return [];
  }
  const copies = allArchiveCopies(folder, archives, ext);
  let liveHash: string | undefined;
  try {
    liveHash = logHash(path.join(folder, file));
  } catch (error) {
    notedUnless(error, 'checking the live workbook for retained edits', 'ENOENT');
  }
  const context = { folder, ext, now, copies, liveHash, defer };
  const out: (KeptEdit & { t: number })[] = [];
  for (const { name, work } of names) {
    try {
      const edit = readKeptEdit(context, name, work);
      if (edit) out.push(edit);
    } catch (error) {
      noted(error, 'reading a kept edit'); // Held or gone meanwhile. The next update looks again.
      defer?.(RETAINED_EDIT_AGE);
    }
  }
  return out.sort((left, right) => left.t - right.t).map(({ t: _time, ...edit }) => edit);
}

type KeptRead = {
  folder: string;
  ext: string;
  now: number;
  copies: ArchiveCopy[];
  liveHash?: string;
  defer?: (delay: number) => void;
};

/** #278: Recovered originals already verified by the saving call need a delay only if their bytes differ. */
function readKeptEdit(context: KeptRead, name: string, work: KeptWorkingFile): (KeptEdit & { t: number }) | undefined {
  const { folder, ext, now, copies, liveHash, defer } = context;
  const file = path.join(folder, name);
  const stat = fs.statSync(file);
  if (!stat.isFile()) return;
  const { ctimeMs } = stat;
  const delay = work.kind === 'old' ? RETAINED_EDIT_AGE - (now - ctimeMs) : 0;
  if (delay > 0 && path.basename(name) === name) {
    defer?.(delay);
    return;
  }
  const bytes = fs.readFileSync(file);
  const hash = sha256(bytes);
  if (alreadyArchived(copies, name, file, work, bytes.length, hash)) return;
  if (!sameKind(ext, bytes) || (work.kind === 'old' && (hash === liveHash || settledSibling(file, hash)))) return;
  if (delay > 0) {
    defer?.(delay);
    return;
  }
  const original = work.kind === 'old'
    ? recordedArchive(file, copies, work.baseHash) ?? findArchiveCopy(copies, work.archiveId, work.baseHash)
    : undefined;
  return { name, hash, base: original ? { file: original.file, hash: work.baseHash } : null, t: ctimeMs };
}

/**
 * File the reviewed bytes under a dated "saved meanwhile" name. Keep the shared source in place. If the archive
 * refuses the copy, an exclusive .kept or .left sibling marks those bytes as reviewed so they are not merged again.
 * Return the names that were filed.
 */
type ReviewedKept = { name: string; hash: string; left?: boolean };

export function settleKept(folder: string, file: string, kept: ReviewedKept[]): string[] {
  const prefix = workingPrefix(file);
  const recovery = kept.some((item) => path.basename(item.name) !== item.name)
    ? discoverReviewedRecoveries(folder, prefix)
    : undefined;
  const mine = kept.flatMap((edit) => {
    const basename = path.basename(edit.name);
    const work = basename === edit.name || recovery?.has(edit.name) ? keptWork(prefix, basename) : undefined;
    return work ? [{ edit, work }] : [];
  });
  if (!mine.length) return [];
  const dir = archiveOf(folder);
  const copies = archiveCopies(dir, path.extname(file));
  const context = { folder, dir, file, copies };
  return mine.flatMap(({ edit, work }) => settleReviewedCopy(context, edit, work) ? [edit.name] : []);
}

function settleReviewedCopy(
  { folder, dir, file, copies }: { folder: string; dir: string; file: string; copies: ArchiveCopy[] },
  edit: ReviewedKept, work: KeptWorkingFile,
): boolean {
  try {
    const source = path.join(folder, edit.name);
    const bytes = fs.readFileSync(source);
    if (sha256(bytes) !== edit.hash) return false;
    const saved = fs.statSync(source).mtime;
    try {
      if (!ownsArchivedEdit(copies, edit.name, work, bytes.length, edit.hash)) {
        copies.push(archiveKeptEdit(dir, file, edit.name, bytes, saved));
      }
      return !!checkedLog(source, edit.hash);
    } catch (error) {
      noted(error, 'filing a kept edit');
      // Mark the same bytes reviewed so they are not merged before the next filing attempt.
      if (edit.name.endsWith('.old') && checkedLog(source, edit.hash)) {
        const retained = `${source.slice(0, -4)}.${edit.left ? 'left' : 'kept'}`;
        restoreWorkingLog(source, retained);
      }
    }
  } catch (error) {
    noted(error, 'reading or recording a kept edit');
  }
  return false;
}

function discoverReviewedRecoveries(folder: string, prefix: string): Set<string> {
  return new Set(archiveNames(folder).flatMap((name) => recoveredWorkbookNames(folder, name, prefix)));
}

/** Keep a displaced edit at the live name or file it as a retained edit if another PC took that name. */
function putBackOrFile(at: string, aside: string, dir: string, saved: Date, identity?: LockIdentity): void {
  if (restoreWorkingLog(aside, at, true, identity)) return;
  if (!fs.existsSync(at)) throw new Error(`Could not restore the Q&A workbook at ${at}`);
  try {
    const bytes = fs.readFileSync(aside);
    const retained = archiveKeptEdit(dir, path.basename(at), aside, bytes, saved);
    noted(new Error(`Saved meanwhile at ${retained.file}`), 'retaining a displaced Q&A workbook');
  } catch (error) {
    if (!fs.existsSync(at) || !isKind(error, 'EBUSY', 'EPERM', 'EACCES')) throw error;
    noted(error, `filing the retained log edit at ${aside}`);
  }
}

/** #278: A peer-displaced snapshot stays recoverable even if the archive directory refuses a new copy. */
function saveCheckedCopy(
  folder: string, file: string, name: string, ext: string, base: Uint8Array, displaced: boolean, dir?: string,
): CreatedCopy {
  try {
    return createLogCopy(dir ?? archiveOf(folder), name, ext, base);
  } catch (error) {
    if (!displaced) throw error;
    const id = workingId(file);
    const recovery = asideName(`${id}.tmp`, id, sha256(base));
    try {
      const kept = createLogCopy(folder, recovery.slice(0, -4), '.old', base);
      noted(new Error(`The checked workbook remains at ${kept.file}`), 'retaining a displaced Q&A workbook');
    } catch (refusal) {
      noted(refusal, 'keeping the checked Q&A workbook after an archive refusal');
    }
    throw error;
  }
}

function checkedBase(checked: Buffer, was: string, base?: Uint8Array): Uint8Array {
  return base && sha256(base) === was ? base : checked;
}

/**
 * Archive the version the update was made from before publishing. If the log is open or the checked version
 * changes, return 'later' so the next update starts from the peer's bytes instead of replacing them.
 */
export function saveLog(o: {
  folder: string; file: string; bytes: Uint8Array; was: string; at: Date; baseBytes?: Uint8Array;
  /** #2451: The claim the save holds and the identity that tells its lock files from another editor's. */
  claim?: EditClaim; identity?: LockIdentity;
}): LogSave {
  const at = path.join(o.folder, o.file);
  const ext = path.extname(o.file);
  const stem = o.file.slice(0, o.file.length - ext.length);
  restoreAside(o.folder, o.file, o.identity);
  const busy = () => busyLogSave(o.folder, o.file, o.identity, o.claim);
  const early = busy();
  if (early) return early;
  const checked = readLogSnapshot(o.folder, o.file, () => readLiveLog(at));
  if (!checked || sha256(checked) !== o.was) return { status: 'later', reason: 'conflict' };
  const base = checkedBase(checked, o.was, o.baseBytes);
  const id = workingId(o.file);
  const aside = asideName(path.join(o.folder, `${id}.tmp`), id, o.was);
  const date = stamp(o.at);
  const archiveName = `${fit(stem, ` ${date}${ext}`)} ${date}`;
  const outputHash = sha256(o.bytes);
  const stage = stageLog(o.folder, id, o.bytes);
  let stageNeeded = false;
  const retainStage = (error: unknown) => {
    stageNeeded = true;
    noted(error, `the unpublished Q&A update remains at ${stage.file}`);
  };
  try {
    const earlier = fs.readdirSync(o.folder);
    const found = archiveIn(o.folder);
    const existingArchive = found && path.join(o.folder, found);
    const asideClaim = fs.lstatSync(at, { bigint: true, throwIfNoEntry: false });
    const context = { at, aside, asideClaim, stage, outputHash, hash: o.was, retainStage, identity: o.identity };
    const fileArchive = (displaced: boolean) =>
      saveCheckedCopy(o.folder, o.file, archiveName, ext, base, displaced, existingArchive);
    const result = saveMovedLog(context, fileArchive, o.at, busy);
    if (result.status === 'written') {
      recordArchivedBaselines(o.folder, o.file, o.was, result.archive, earlier);
    }
    return result;
  } finally {
    if (!stageNeeded) removeStagedLog(stage.file);
  }
}

function saveMovedLog(
  log: MovedLog, fileArchive: (displaced: boolean) => CreatedCopy, date: Date, busy: () => LogSave | undefined,
): LogSave {
  const { at, aside, hash } = log;
  let archive: CreatedCopy | undefined;
  try {
    return guardMovedLog(log, () => {
      // #2451: An owner file that appeared while this save prepared stops it before the live workbook moves.
      const late = busy();
      if (late) return late;
      const moved = moveLiveLog(at, aside);
      if (moved === 'refused' || moved === 'busy') {
        // Archive only if a peer displaced the checked bytes. #2451: unchanged bytes another program holds are busy.
        if (!checkedLog(at, hash)) fileArchive(true);
        else if (moved === 'busy') return busy() ?? { status: 'later', reason: 'busy' };
        return { status: 'later', reason: 'conflict' };
      }
      const copy = fileArchive(logHash(aside) !== hash);
      if (logHash(copy.file) !== hash) throw new Error('the archive copy differs');
      archive = copy;
      if (moved === 'defer' || !checkedLog(aside, hash)) {
        putBackOrFile(at, aside, path.dirname(archive.file), date, log.identity);
        return { status: 'later', reason: 'conflict' };
      }
      const result = publishMovedLog(log, archive);
      if (result.status === 'written') tidyArchivedAside(log, archive);
      return result;
    });
  } finally {
    // #2247: Check the aside after the guard has had a chance to restore the workbook. With no live workbook the
    // aside is the only copy, so it is not marked archived and restoreAside can still bring it back.
    if (archive && fs.existsSync(at) && fs.existsSync(aside)) rememberArchive(aside, archive.name);
  }
}

/** a new log in `folder`: `file`, or the first free "name (2).ext" when that is taken; never replaces a file */
export function createLog(folder: string, file: string, bytes: Uint8Array): string {
  const ext = path.extname(file);
  return createLogCopy(folder, file.slice(0, file.length - ext.length), ext, bytes).name;
}
