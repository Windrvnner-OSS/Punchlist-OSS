/**
 * The folder a deal's Q&A log lives in: the log is the team's own file there, edited with or without the
 * app. Before publishing, the app moves the live log to a recoverable name on the share. It files displaced versions
 * under free dated names in the archive. A save tidies only its own proven redundant work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readZip, partText } from './zipParts';
import { isKind } from '../domain/errors';
import {
  asideName, checkedLog, createLogCopy, logHash, moveLiveLog, publishMovedLog, recoverAfterArchiveFailure,
  removeStagedLog, restoreWorkingLog, sha256, stageLog, workingId, workingPrefix,
  tidyArchivedAside, type CreatedCopy, type LogSave, type MovedLog,
} from './qaLogPublication';
import { noted, notedUnless } from '../ports/errorNotes';
import { makeStagingFolder } from './temporaryFile.mjs';
import { readLogSnapshot, settleLogCopyReceipt } from './qaLogReceipts';
import { archiveIn, archiveNames, archiveOf } from './qaLogArchive';
import {
  archiveRecord, keptWork, recordArchivedBaselines, recoveredWorkbookNames, rememberArchive, type KeptWorkingFile,
} from './qaLogWorkbookRecovery';

/** The longest name most shares take, in bytes. */
const MAX_NAME = 255;

export const RETAINED_EDIT_AGE = 60_000;

export { sha256 } from './qaLogPublication';
export { archiveOf } from './qaLogArchive';

/** "2026-11-15 1612", in this PC's time */
function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}${p(at.getMinutes())}`;
}
/** a log's name cut short, if need be, so that it fits a file name with `rest` (a date, a name, an extension) after it */
function fit(name: string, rest: string): string {
  let n = name; while (n && Buffer.byteLength(n + rest) > MAX_NAME - 6) n = n.slice(0, -1);   // 6: room for " (99)"
  return n.trimEnd();
}

/**
 * Who has the log open, from the lock file their program leaves beside it: null when it is not open, '' when it is but the
 * name can't be read. Excel's "~$<file>" holds the name as it is set in Office: a length byte and the name, then at byte 54
 * the same length and the name in UTF-16, which is what is shown, and only when the two lengths agree (a damaged file shows
 * no name rather than a wrong one). LibreOffice's ".~lock.<file>#" is a line of commas, a comma in a field escaped with a
 * backslash ("Doe\, Jay"): the person's name first, then their user name. Only the start of either file is read.
 */
export function whoHasOpen(folder: string, file: string): string | null {
  const excel = path.join(folder, `~$${file}`), office = path.join(folder, `.~lock.${file}#`);
  const read = (f: string) => {
    let fd: number | undefined;
    try { fd = fs.openSync(f, 'r'); const b = Buffer.alloc(1024); return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      noted(e, 'reading a lock file');
      return Buffer.alloc(0); // a lock file we may not read still says it is open
    }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const x = read(excel);
  if (x) {
    const n = x.length > 55 ? x.readUInt16LE(54) : 0;
    return n > 0 && n <= 54 && x[0] === n && x.length >= 56 + 2 * n ? clean(x.subarray(56, 56 + 2 * n).toString('utf16le')) : '';
  }
  const o = read(office);
  if (o) {
    const f = (o.toString('utf8').split(/[;\n]/)[0] ?? '').split(/(?<!\\),/).map((v) => v.replace(/\\(.)/g, '$1'));
    return clean(f[0] ?? '') || clean(f[1] ?? '');
  }
  return null;
}
/** a name read from a lock file, or '' when what was read is not one: it has a letter, and no control, direction-changing or broken characters */
const clean = (s: string) => {
  const t = s.replace(/\0/g, '').trim();
  return t && /\p{L}/u.test(t) && !/[\x00-\x1F\x7F-\x9F\uFFFD\u200E\u200F\u202A-\u202E\u2066-\u2069]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(t) ? t.slice(0, 80) : '';
};

/**
 * A save cut off between moving the log aside and putting the new version in place (the app closed, the share dropped)
 * leaves the log under its aside name and nothing at its own. Put it back, the newest if there are several. One moved aside
 * in the last minute is left alone: another PC may be saving it this moment. A minute by the folder's own clock, which
 * stamps the file, not this PC's, which may differ from it by minutes. True when the log is back.
 */
export function restoreAside(folder: string, file: string): boolean {
  try {
    return putBack(folder, file);
  } catch (error) {
    noted(error, 'putting a file back');
    return false;
  }
}
/**
 * Use the shared folder clock measured by an empty directory, not this PC's clock.
 */
function folderNow(folder: string): number | null {
  let probe: string | undefined;
  try {
    probe = makeStagingFolder(folder);
    return fs.statSync(probe).ctimeMs;
  } catch (error) {
    noted(error, 'probing the folder clock');
    return null;
  } finally {
    // rmdir never removes a file or a directory that contains a peer's workbook.
    if (probe) {
      try {
        fs.rmdirSync(probe);
      } catch (error) {
        noted(error, 'removing an empty folder clock probe');
      }
    }
  }
}

function putBack(folder: string, file: string): boolean {
  const at = path.join(folder, file);
  if (fs.existsSync(at)) return false;
  const prefix = workingPrefix(file);
  const names = fs.readdirSync(folder);
  const copies = allArchiveCopies(folder, archiveNames(folder), path.extname(file));
  const candidates = names.flatMap((name) => {
    const work = keptWork(prefix, name);
    if (work?.kind !== 'old') return [];
    const source = path.join(folder, name);
    const stat = fs.statSync(source);
    if (!stat.isFile()) return [];
    const hash = logHash(source);
    return alreadyArchived(copies, name, source, work, stat.size, hash) ? [] : [{ source, time: stat.ctimeMs }];
  });
  candidates.sort((a, b) => b.time - a.time);
  const newest = candidates[0];
  if (!newest) return false;
  const now = folderNow(folder);
  if (now === null || now - newest.time < RETAINED_EDIT_AGE) return false;
  return restoreWorkingLog(newest.source, at, true);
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
    noted(error, 'listing the archive');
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

function archiveHash(copy: ArchiveCopy): string {
  try {
    copy.hash ??= sha256(fs.readFileSync(copy.file));
  } catch (error) {
    noted(error, 'hashing an archived copy');
    copy.hash = '';
  }
  return copy.hash;
}

/** The same save attempt keeps its identity when an aside is renamed to .kept or .left. */
function savedMeanwhile(name: string): string {
  const id = path.basename(name, path.extname(name));
  return ` saved meanwhile [${sha256(Buffer.from(id))}]`;
}

function ownsArchivedEdit(
  copies: ArchiveCopy[], name: string, work: KeptWorkingFile, size: number, hash: string,
): boolean {
  if (work.baseHash === hash && findArchiveCopy(copies, work.archiveId, hash)) return true;
  const suffix = savedMeanwhile(name);
  for (const copy of copies) {
    if (copy.size !== size) continue;
    const stem = path.basename(copy.name, path.extname(copy.name)).replace(/ \(\d+\)$/, '');
    if (stem.endsWith(suffix) && archiveHash(copy) === hash) return true;
  }
  return false;
}

function archiveKeptEdit(dir: string, file: string, workingName: string, bytes: Uint8Array, at: Date): string {
  const ext = path.extname(file);
  const suffix = ` ${stamp(at)}${savedMeanwhile(workingName)}`;
  const stem = fit(path.basename(file, ext), `${suffix}${ext}`);
  const { name, file: copy } = createLogCopy(dir, `${stem}${suffix}`, ext, bytes);
  if (logHash(copy) !== sha256(bytes)) throw new Error('the archive copy differs');
  return name;
}

/**
 * whether `bytes` are a file of the kind `ext` names: an OpenDocument package (.ods, which names itself in "mimetype"), an
 * Office one (.xlsx, .xlsm), an old Office file (.xls), or none of these (.csv)
 */
const sameKind = (ext: string, b: Uint8Array) => {
  const zip = b[0] === 0x50 && b[1] === 0x4b, ole = b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0; const e = ext.toLowerCase();
  if (e === '.xls') return ole; if (e === '.csv') return !zip && !ole; if (!zip) return false;
  // only a package that shows it is the other kind is another log's: a damaged one (cut short) is still this log's to file
  try {
    const z = readZip(b);
    return e === '.ods' ? partText(z, '[Content_Types].xml') === null : partText(z, 'mimetype') === null;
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
    return [];
  }
  if (!names.length) return [];
  const now = folderNow(folder);
  if (now === null) return [];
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
    }
  }
  return out.sort((x, y) => x.t - y.t).map(({ t: _, ...k }) => k);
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
  const original = recordedArchive(file, copies, work.baseHash)
    ?? findArchiveCopy(copies, work.archiveId, work.baseHash);
  const base = original ? { file: original.file, hash: work.baseHash } : null;
  return { name, hash, base, t: ctimeMs };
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
  return mine.flatMap(({ edit, work }) => settleReviewedCopy({ folder, dir, file }, edit, work) ? [edit.name] : []);
}

function settleReviewedCopy(
  { folder, dir, file }: { folder: string; dir: string; file: string },
  edit: ReviewedKept, work: KeptWorkingFile,
): boolean {
  try {
    const source = path.join(folder, edit.name);
    const bytes = fs.readFileSync(source);
    if (sha256(bytes) !== edit.hash) return false;
    const saved = fs.statSync(source).mtime;
    try {
      const copies = archiveCopies(dir, path.extname(file));
      if (!ownsArchivedEdit(copies, edit.name, work, bytes.length, edit.hash)) {
        archiveKeptEdit(dir, file, edit.name, bytes, saved);
      }
      return true;
    } catch (error) {
      noted(error, 'filing a kept edit');
      // Mark the same bytes reviewed so they are not merged before the next filing attempt.
      if (edit.name.endsWith('.old')) {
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
function putBackOrFile(at: string, aside: string, dir: string, saved: Date): void {
  if (restoreWorkingLog(aside, at, true)) return;
  try {
    const bytes = fs.readFileSync(aside);
    const retained = archiveKeptEdit(dir, path.basename(at), aside, bytes, saved);
    noted(new Error(`Saved meanwhile at ${path.join(dir, retained)}`), 'retaining a displaced Q&A workbook');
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

export function saveLog(o: {
  folder: string; file: string; bytes: Uint8Array; was: string; at: Date; baseBytes?: Uint8Array;
}): LogSave {
  const at = path.join(o.folder, o.file);
  const ext = path.extname(o.file);
  const stem = o.file.slice(0, o.file.length - ext.length);
  restoreAside(o.folder, o.file);
  const by = whoHasOpen(o.folder, o.file);
  if (by !== null) return { status: 'later', ...(by ? { by } : {}) };
  const { bytes: checked, receipts: recovered } = readLogSnapshot(o.folder, o.file, () => checkedLog(at, o.was));
  if (!checked) return { status: 'later' };
  const base = o.baseBytes && sha256(o.baseBytes) === o.was ? o.baseBytes : checked;
  const id = workingId(o.file);
  const tmp = path.join(o.folder, `${id}.tmp`);
  const aside = asideName(tmp, id, o.was);
  const date = stamp(o.at);
  const archiveName = `${fit(stem, ` ${date}${ext}`)} ${date}`;
  const outputHash = sha256(o.bytes);
  const stage = stageLog(o.folder, id, o.bytes);
  let stageNeeded = false;
  try {
    const earlier = fs.readdirSync(o.folder);
    const found = archiveIn(o.folder);
    const existingArchive = found && path.join(o.folder, found);
    const asideClaim = fs.lstatSync(at, { bigint: true, throwIfNoEntry: false });
    if (!moveLiveLog(at, aside)) {
      // A refused move archives nothing unless a peer already displaced the checked bytes.
      if (!checkedLog(at, o.was)) {
        saveCheckedCopy(o.folder, o.file, archiveName, ext, base, true, existingArchive);
      }
      return { status: 'later' };
    }
    const retainStage = (error: unknown) => {
      stageNeeded = true;
      noted(error, `the unpublished Q&A update remains at ${stage.file}`);
    };
    const context = { at, aside, asideClaim, stage, outputHash, hash: o.was, retainStage };
    const result = saveMovedLog(context, () => {
      const displaced = logHash(aside) !== o.was;
      return saveCheckedCopy(o.folder, o.file, archiveName, ext, base, displaced, existingArchive);
    }, o.at);
    if (result.status === 'written') {
      for (const receipt of recovered) settleLogCopyReceipt(receipt);
      recordArchivedBaselines(o.folder, o.file, o.was, result.archive, earlier);
    }
    return result;
  } finally {
    if (!stageNeeded) removeStagedLog(stage.file);
  }
}

function saveMovedLog(log: MovedLog, fileArchive: () => CreatedCopy, date: Date): LogSave {
  const { at, aside, hash } = log;
  let archive: CreatedCopy;
  try {
    archive = fileArchive();
    if (logHash(archive.file) !== hash) throw new Error('the archive copy differs');
  } catch (error) {
    return recoverAfterArchiveFailure(log, error);
  }
  if (!checkedLog(aside, hash)) {
    try {
      putBackOrFile(at, aside, path.dirname(archive.file), date);
    } finally {
      if (fs.existsSync(aside)) rememberArchive(aside, archive.name);
    }
    return { status: 'later' };
  }
  const result = publishMovedLog(log, archive);
  if (result.status === 'written' && tidyArchivedAside(log, archive)) rememberArchive(aside, archive.name);
  return result;
}

/** a new log in `folder`: `file`, or the first free "name (2).ext" when that is taken; never replaces a file */
export function createLog(folder: string, file: string, bytes: Uint8Array): string {
  const ext = path.extname(file);
  return createLogCopy(folder, file.slice(0, file.length - ext.length), ext, bytes).name;
}
