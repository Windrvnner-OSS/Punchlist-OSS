/**
 * The folder a deal's Q&A log lives in: the log is the team's own file there, edited with or without the
 * app. Before the app saves over it, the version it replaces goes, dated, to the folder's archive: the folder's own when it
 * has one ("Archive", "Old", "Superseded", "Prior versions", with or without a number in front); otherwise "01. Archive" is
 * made. Nothing in the folder is ever deleted except the app's own working files: a copy the log or its archive already
 * holds, or a new version the app can make again. An archive file is created only under a free name.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readZip, partText } from './zipParts';
import { hasCompoundHeader, hasZipHeader, isWorkbook, windowsPath } from '../domain/sheets';
import { noted } from '../ports/errorNotes';
import { cutToBytes } from './temporaryFile.mjs';

/**
 * a folder name that reads as an archive: "Archive", "02 - Old", "Superseded docs", "Prior versions", "Version history" (a bare "History" may hold anything). Only "Archive" and
 * "Superseded" may go on with more words ("Archive - Q&A"); "History and Background" or "Old drafts" is not an archive.
 */
const ARCHIVE = /^(?:\d+[\s._-]*)?(?:(?:archived?|superseded)(?:\s.*)?|old(?: versions?)?|prior versions?|previous versions?|version history)$/i;
/** the longest file name most file systems and shares take, in bytes */
const MAX_NAME = 255;

export const RETAINED_EDIT_AGE = 60_000;

export const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

/** the folder's own archive, or undefined when it has none */
function archiveIn(folder: string): string | undefined {
  const found = fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory() && ARCHIVE.test(e.name.trim())).map((e) => e.name).sort();
  return found.find((n) => /^(?:\d+[\s._-]*)?archive$/i.test(n.trim())) ?? found[0];   // a plain "Archive" first, if there are several
}
/** the folder's archive, made as "01. Archive" when it has none */
export function archiveOf(folder: string): string {
  let name = archiveIn(folder);
  // none: "01. Archive" is made, or "01. Archive (2)" when a file already has that name
  for (let k = 1; !name; k++) { const n = `01. Archive${k > 1 ? ` (${k})` : ''}`; const at = path.join(folder, n); if (!fs.existsSync(at)) fs.mkdirSync(at); if (fs.statSync(at).isDirectory()) name = n; else if (k > 99) throw new Error('No archive folder could be made'); }
  return path.join(folder, name);
}

/** "2026-11-15 1612", in this PC's time */
function stamp(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}${p(at.getMinutes())}`;
}
/** a log's name cut short, if need be, so that it fits a file name with `rest` (a date, a name, an extension) after it */
function fit(name: string, rest: string): string {
  // Leave room for a collision suffix such as " (99)".
  return cutToBytes(name, MAX_NAME - 6 - Buffer.byteLength(rest)).trimEnd();
}
/**
 * writes a new file under the first free name: "<base><ext>", then "<base> (2)<ext>" and so on; never replaces one. The
 * name is claimed first, with an exclusive open: from then on the file there is this call's own (no copy is ever
 * replaced or renamed over), and a failure to claim takes nothing away (#21). The bytes go through the claimed handle,
 * and the copy counts as written only when the handle closes cleanly and the name still holds that file. A write that
 * fails part-way (a share that drops) takes away only that file, so no version is ever a partial one.
 */
function create(dir: string, base: string, ext: string, bytes: Uint8Array): string {
  for (let k = 1; ; k++) {
    const name = `${base}${k > 1 ? ` (${k})` : ''}${ext}`;
    const at = path.join(dir, name);
    let fd: number;
    try { fd = fs.openSync(at, 'wx'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST' && k <= 99) continue;
      throw e;   // nothing was claimed, so nothing is taken away
    }
    let mine: fs.BigIntStats | undefined;
    try {
      mine = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, bytes);
      const open = fd;
      fd = -1;   // a closed handle's number may be given to another file: it is never used again
      fs.closeSync(open);
      if (identityOf(at, mine) === 'other') throw new Error('Another file took the name of the copy being written');
      return name;
    } catch (e) {
      takeAway(at, fd, mine);
      throw e;
    } finally {
      if (fd >= 0) try { fs.closeSync(fd); } catch (error) { noted(error, 'closing a file'); /* already failing */ }
    }
  }
}
/**
 * Whether `at` is still the file `claimed`: 'same' or 'other' by device, file number and creation time, or 'unknown'
 * when the share gives no file number or creation time to tell files apart by.
 */
function identityOf(at: string, claimed: fs.BigIntStats): 'same' | 'other' | 'unknown' {
  const now = fs.lstatSync(at, { bigint: true });
  if (claimed.ino === 0n || claimed.birthtimeNs === 0n) return 'unknown';
  const same = now.ino === claimed.ino && now.dev === claimed.dev && now.birthtimeNs === claimed.birthtimeNs;
  return same ? 'same' : 'other';
}
/**
 * Empties the file claimed as `fd` (if its handle is still open), which only touches that file, then removes `at` if it
 * is still that file. A file another PC put there since (even one given a freed file number) stays. Where a share
 * cannot tell files apart, an empty file stays: the next save moves on to the next name.
 */
function takeAway(at: string, fd: number, claimed: fs.BigIntStats | undefined): void {
  if (fd >= 0) try { fs.ftruncateSync(fd, 0); }
  catch (error) { noted(error, 'truncating a file'); /* the removal below is tried all the same */ }
  try {
    if (claimed && identityOf(at, claimed) === 'same') fs.rmSync(at);
  } catch (error) {
    noted(error, 'removing a claimed file'); /* the share is gone: the next save finds the name taken and moves on */
  }
}
type LogSave = { status: 'written'; archive: string } | { status: 'later'; by?: string };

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
 * Save `bytes` over the log `file` in `folder`, which must still hold `was` (the version the new one was made from): that
 * version goes to the folder's archive first, dated, so nothing anyone wrote is lost. "later": the file is open somewhere, or
 * changed since it was read (someone saved a moment ago); nothing was written, and the next update starts from their version.
 */
// Tie each working file to the full original filename, extension included, the way the app tells two files apart
// (case does not matter on Windows), while keeping the name byte-bounded (#278).
const workingPrefix = (file: string) => `~qa-log-${sha256(Buffer.from(windowsPath(file)))}.`;
const workingId = (file: string) => `${workingPrefix(file)}${crypto.randomBytes(4).toString('hex')}`;

type KeptWorkingFile = { kind: 'old' | 'kept' | 'left'; archiveId: string; baseHash: string };
type WorkingFile = { kind: 'tmp' } | KeptWorkingFile;

function workingFile(prefix: string, name: string): WorkingFile | undefined {
  if (!name.startsWith(prefix)) return undefined;
  const suffix = name.slice(prefix.length);
  if (/^[0-9a-f]{8}\.tmp$/.test(suffix)) return { kind: 'tmp' };
  const matched = /^[0-9a-f]{8}\.([0-9a-f]{64})\.([0-9a-f]{64})\.(old|kept|left)$/.exec(suffix);
  if (!matched) return undefined;
  return { kind: matched[3] as 'old' | 'kept' | 'left', archiveId: matched[1], baseHash: matched[2] };
}

/**
 * A save cut off between moving the log aside and putting the new version in place (the app closed, the share dropped)
 * leaves the log under its aside name and nothing at its own. Put it back, the newest if there are several. One moved aside
 * in the last minute is left alone: another PC may be saving it this moment. A minute by the folder's own clock, which
 * stamps the file, not this PC's, which may differ from it by minutes. True when the log is back.
 */
// another PC may remove its aside file between the steps: nothing to put back then
export function restoreAside(folder: string, file: string): boolean {
  try {
    return putBack(folder, file);
  } catch (error) {
    noted(error, 'putting a file back');
    return false;
  }
}
/**
 * The time by the folder's own clock: the change time of an empty file made there and taken away again, or null when none can
 * be made. A file's age is told against this, never against this PC's clock.
 */
function folderNow(folder: string, file: string): number | null {
  const probe = path.join(folder, `${workingId(file)}.tmp`);
  try { fs.writeFileSync(probe, new Uint8Array(0), { flag: 'wx' }); return fs.statSync(probe).ctimeMs; }
  catch (error) { noted(error, 'probing the folder clock'); return null; } finally { tidy(probe); }
}
function putBack(folder: string, file: string): boolean {
  const at = path.join(folder, file); if (fs.existsSync(at)) return false;
  const prefix = workingPrefix(file);
  let names: string[]; try { names = fs.readdirSync(folder); }
  catch (error) { noted(error, 'listing the folder'); return false; }
  const left = names.filter((name) => workingFile(prefix, name)?.kind === 'old')
    .map((n) => ({ n, t: fs.statSync(path.join(folder, n)).ctimeMs })).sort((a, b) => b.t - a.t);   // ctime: when it was moved aside
  const old = left[0]; if (!old) return false;
  const now = folderNow(folder, file);
  if (now === null || now - old.t < RETAINED_EDIT_AGE) return false;
  try { fs.renameSync(path.join(folder, old.n), at); return true; }
  catch (error) { noted(error, 'renaming a leftover'); return false; }
}

/**
 * Takes away this log's own working files (".tmp" and ".old") that an earlier save could not remove because
 * another program held them for a moment (a sync client uploading the new version). Only those over a minute old by
 * the folder's clock (`now`: when this save's own working file was made; another PC may be saving this moment), only while
 * this log is in place. A moved-aside file goes when this log or a verified archive for that attempt holds its bytes.
 * A temporary output goes when its bytes are already held or when it is an empty clock probe. A file whose original
 * name cannot be verified stays in the folder.
 */
function tidyLeftovers(folder: string, file: string, archive: string, now: number): void {
  const ext = path.extname(file);
  const prefix = workingPrefix(file);
  if (!fs.existsSync(path.join(folder, file))) return;
  let names: string[]; try { names = fs.readdirSync(folder); }
  catch (error) { noted(error, 'listing the folder'); return; }
  // the leftovers first, by size and hash, so the archive is walked once and only files of a leftover's size are read
  const left: { name: string; file: string; work: WorkingFile; size: number; hash: string }[] = [];
  for (const name of names) {
    const work = workingFile(prefix, name);
    if (work?.kind !== 'tmp' && work?.kind !== 'old') continue;
    try {
      const file = path.join(folder, name);
      if (now - fs.statSync(file).ctimeMs < RETAINED_EDIT_AGE) continue;
      const bytes = fs.readFileSync(file);
      left.push({ name, file, work, size: bytes.length, hash: sha256(bytes) });
    }
    catch (error) { noted(error, 'reading a leftover'); /* still held, or gone meanwhile: the next save tries again */ }
  }
  if (!left.length) return;
  const active = path.join(folder, file);
  const size = fs.statSync(active).size;
  const logHash = left.some((entry) => entry.size === size) ? sha256(fs.readFileSync(active)) : undefined;
  const copies = archiveCopies(archive, ext);
  const archived = [...copies.values()];
  for (const { name, file, work, size, hash } of left) {
    const held = work.kind === 'tmp'
      ? size === 0 || archived.some((copy) => copy.size === size && archiveHash(copy) === hash)
      : ownsArchivedEdit(copies, name, work, size, hash);
    if (logHash === hash || held) tidy(file);
  }
}
/** removes a working file, leaving it for the next save's tidyLeftovers when another program holds it: the save itself is done */
const tidy = (f: string) => { try { fs.rmSync(f, { force: true }); }
catch (error) { noted(error, 'removing a temporary file'); /* left for the next save */ } };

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
function keptWork(prefix: string, name: string): KeptWorkingFile | undefined {
  const work = workingFile(prefix, name);
  return work && work.kind !== 'tmp' ? work : undefined;
}

type ArchiveCopy = { name: string; file: string; size: number; hash?: string };

function indexArchiveCopy(copies: Map<string, ArchiveCopy>, copy: ArchiveCopy): void {
  copies.set(sha256(Buffer.from(copy.name)), copy);
}

function archiveCopies(archive: string | undefined, ext: string): Map<string, ArchiveCopy> {
  const copies = new Map<string, ArchiveCopy>();
  if (!archive) return copies;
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
      if (stat.isFile()) indexArchiveCopy(copies, { name: entry, file, size: stat.size });
    } catch (error) { noted(error, 'reading an archived copy'); /* gone meanwhile */ }
  }
  return copies;
}

function readArchiveHash(file: string): string {
  try {
    return sha256(fs.readFileSync(file));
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
  copies: Map<string, ArchiveCopy>, name: string, work: KeptWorkingFile, size: number, hash: string,
): boolean {
  const base = copies.get(work.archiveId);
  // An indexed archive name is only evidence after its bytes are checked again (#2271).
  if (base && work.baseHash === hash && readArchiveHash(base.file) === hash) return true;
  const suffix = savedMeanwhile(name);
  for (const copy of copies.values()) {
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
  const name = create(dir, `${stem}${suffix}`, ext, bytes);
  const archived = path.join(dir, name);
  if (sha256(fs.readFileSync(archived)) !== sha256(bytes)) throw new Error('the archive copy differs');
  return { name, file: archived, size: bytes.length };
}

/**
 * whether `bytes` are a file of the kind `ext` names: an OpenDocument package (.ods, which names itself in "mimetype"), an
 * Office one (.xlsx, .xlsm), an old Office file (.xls), or none of these (.csv)
 */
const sameKind = (ext: string, b: Uint8Array) => {
  const kind = ext.toLowerCase();
  if (kind === '.xls') return hasCompoundHeader(b);
  if (kind === '.csv') return !isWorkbook(b);
  if (!hasZipHeader(b)) return false;
  // only a package that shows it is the other kind is another log's: a damaged one (cut short) is still this log's to file
  try {
    const z = readZip(b);
    return kind === '.ods' ? partText(z, '[Content_Types].xml') === null : partText(z, 'mimetype') === null;
  }
  catch (error) { noted(error, 'reading the file as a zip'); return true; }
};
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
  let names: { name: string; work: KeptWorkingFile }[];
  try {
    names = fs.readdirSync(folder).flatMap((name) => {
      const work = keptWork(prefix, name);
      return work ? [{ name, work }] : [];
    });
  } catch (error) {
    noted(error, 'listing the kept edits');
    return [];
  }
  if (!names.length) return [];
  const now = folderNow(folder, file);
  if (now === null) return [];
  const archive = archiveIn(folder);
  const copies = archiveCopies(archive && path.join(folder, archive), ext);
  const out: (KeptEdit & { t: number })[] = [];
  for (const { name: n, work } of names) {
    try {
      const file = path.join(folder, n);
      const { ctimeMs } = fs.statSync(file);
      if (work.kind === 'old' && now - ctimeMs < RETAINED_EDIT_AGE) {
        defer?.(RETAINED_EDIT_AGE - (now - ctimeMs));
        continue;
      }
      const bytes = fs.readFileSync(file);
      if (!sameKind(ext, bytes)) continue;
      const hash = sha256(bytes);
      const base = work.kind === 'old' ? copies.get(work.archiveId) : undefined;
      if (work.kind === 'old' && ownsArchivedEdit(copies, n, work, bytes.length, hash)) continue;
      const foundBase = base && archiveHash(base) === work.baseHash ? { file: base.file, hash: work.baseHash } : null;
      out.push({ name: n, hash, base: foundBase, t: ctimeMs });
    } catch (error) { noted(error, 'reading a kept edit'); /* held, or gone meanwhile: the next update looks again */ }
  }
  return out.sort((x, y) => x.t - y.t).map(({ t: _, ...k }) => k);
}

/**
 * After an update has brought kept edits into the log (or found nothing to bring in), each goes: first to the archive as
 * a dated "saved meanwhile" copy for that attempt, unless a verified archive already holds it. Only then is it removed
 * from the folder. One changed since it was read stays as it is. One the archive
 * refuses now is renamed ".kept" (".left" when `left`: some of its changes are not in the log): it is in the log already, as far as it could be, so no later update merges it again (a
 * cell someone changes back afterwards stays as they set it), and a later update files it once the archive takes it. Gives
 * the names that went.
 */
export function settleKept(folder: string, file: string, kept: { name: string; hash: string; left?: boolean }[]): string[] {
  const ext = path.extname(file);
  const prefix = workingPrefix(file);
  const gone: string[] = [];
  const mine = kept.flatMap((k) => {
    const work = path.basename(k.name) === k.name ? keptWork(prefix, k.name) : undefined;
    return work ? [{ k, work }] : [];
  });
  if (!mine.length) return gone;
  const dir = archiveOf(folder);
  const copies = archiveCopies(dir, ext);
  for (const { k, work } of mine) {
    try {
      const f = path.join(folder, k.name);
      const b = fs.readFileSync(f);
      if (sha256(b) !== k.hash) continue;
      // dated when they saved it, not when it is filed
      const saved = fs.statSync(f).mtime;
      try {
        if (!ownsArchivedEdit(copies, k.name, work, b.length, k.hash)) {
          indexArchiveCopy(copies, archiveKeptEdit(dir, file, k.name, b, saved));
        }
        if (sha256(fs.readFileSync(f)) !== k.hash) continue;
        fs.rmSync(f);
        gone.push(k.name);
      }
      catch (error) {
        noted(error, 'filing a kept edit');
        // not merged again; filed later
        if (k.name.endsWith('.old') && sha256(fs.readFileSync(f)) === k.hash) {
          fs.renameSync(f, path.join(folder, `${k.name.slice(0, -4)}.${k.left ? 'left' : 'kept'}`));
        }
      }
    }
    catch (error) {
      noted(error, 'moving a kept edit aside');
      // not even renamed: it stays as it is, and the next update merges it again
    }
  }
  return gone;
}

/** Someone saved since the read: their version goes back to the log's name, or to the archive when that is taken. */
function putBackOrFile(at: string, aside: string, dir: string, saved: Date): string {
  if (!fs.existsSync(at)) {
    fs.renameSync(aside, at);
    return '';
  }
  return archiveKeptEdit(dir, path.basename(at), aside, fs.readFileSync(aside), saved).name;
}

export function saveLog(o: { folder: string; file: string; bytes: Uint8Array; was: string; at: Date }): LogSave {
  const at = path.join(o.folder, o.file); const ext = path.extname(o.file); const stem = o.file.slice(0, o.file.length - ext.length);
  const hash = (f: string) => sha256(new Uint8Array(fs.readFileSync(f)));
  restoreAside(o.folder, o.file);
  const by = whoHasOpen(o.folder, o.file); if (by !== null) return { status: 'later', ...(by ? { by } : {}) };
  // not there at all: another PC has it moved aside this moment, so this is "in use", not an error
  try { if (hash(at) !== o.was) return { status: 'later' }; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'later' }; throw e; }
  const id = workingId(o.file), tmp = path.join(o.folder, `${id}.tmp`);
  // `holds`: the archive file with the version moved aside, byte for byte, once known: only then may that version go
  let aside = '', archive = '', holds = '', published = false;
  const dir = archiveOf(o.folder);
  const drop = () => {   // nothing was replaced: no copy may say it was
    if (archive) { fs.rmSync(path.join(dir, archive), { force: true }); if (holds === archive) holds = ''; }
    return { status: 'later' as const };
  };
  try {
    fs.writeFileSync(tmp, o.bytes, { flag: 'wx' });
    try { tidyLeftovers(o.folder, o.file, dir, fs.statSync(tmp).ctimeMs); }
    catch (error) { noted(error, 'tidying leftovers'); /* tidying never fails a save */ }
    const old = new Uint8Array(fs.readFileSync(at));                                   // the version being replaced, as it is
    archive = create(dir, `${fit(stem, ` ${stamp(o.at)}${ext}`)} ${stamp(o.at)}`, ext, old);
    const baseHash = sha256(old);
    aside = path.join(o.folder, `${id}.${sha256(Buffer.from(archive))}.${baseHash}.old`);
    // The log is moved aside in one step, so no save can land on it unseen: one made before the move is in the file moved,
    // and is checked for now; one made after it makes a new file, which the app never replaces (below).
    fs.renameSync(at, aside);
    const moved = hash(aside);
    if (moved !== o.was) {                                                             // someone saved a moment ago: theirs goes back
      holds = putBackOrFile(at, aside, dir, o.at);
      return drop();
    }
    if (baseHash === moved) holds = archive;
    // The new version takes the log's name only if nobody made a file there meanwhile: a link fails on a name in use,
    // where a rename would replace it. A share that has no links (some NAS) gets a rename after one more look.
    // When someone did, theirs stands and the version the app read stays in the archive, dated: it was replaced, by them.
    try { fs.linkSync(tmp, at); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST' || fs.existsSync(at)) return { status: 'later' };
      noted(e, 'linking the new version'); // a share with no links: renamed instead
      fs.renameSync(tmp, at);
    }
    published = true;
    return { status: 'written', archive };
  } catch (e) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) {   // open in Excel
      // a new file took the log's name meanwhile: it stands, and the dated archive copy stays, as when the link finds the name taken
      if (fs.existsSync(aside) && fs.existsSync(at)) return { status: 'later' };
      if (fs.existsSync(aside)) fs.renameSync(aside, at);
      return drop();
    }
    throw e;
  } finally {
    // Tidying up never changes the outcome: once the new version is in place the save is made, and what it wrote is
    // recorded. A working file another program holds stays until the next save.
    tidy(tmp);
    // After publication, another PC may already have moved the new log aside for its own save (#280).
    if (fs.existsSync(aside)) {
      if (!published && !fs.existsSync(at)) fs.renameSync(aside, at);
      else if (holds) tidy(aside);
    }
  }
}

/** a new log in `folder`: `file`, or the first free "name (2).ext" when that is taken; never replaces a file */
export function createLog(folder: string, file: string, bytes: Uint8Array): string {
  const ext = path.extname(file); return create(folder, file.slice(0, file.length - ext.length), ext, bytes);
}
