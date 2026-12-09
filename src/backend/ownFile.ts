/**
 * A PC's own append-only file in the shared folder (its notes on a deal's documents, its check log), kept whole.
 *
 * Every line goes to a copy on this PC first and to the shared folder second, so a line in the shared file is always in
 * the local copy too. When the sync client loses lines from the shared copy (it puts back an older copy, say), they are put
 * back from the local one; this is checked whenever the file is about to be read or written. The two are compared line
 * by line; a file is skipped only when this run compared it and neither copy's size or time has changed since (never on
 * a size alone). The change files (`logRepository.ts`) and conversations (`conversationLog.ts`) are kept the same way.
 */
import type { Folder } from './logRepository';
import { noted } from '../ports/errorNotes';

/**
 * The lines of `text` from `from` on that have their line end, without empty ones: a last line with none is still being
 * written or synced, or is what a failed write left, and is not there yet. Given `once`, a line whose key is already in it
 * is left out and the keys of the others are added to it: a line in a file and in a conflict copy of it, or read again,
 * counts once. A set kept across reads should be given a `key` that is not the line itself (a hash): a line split from
 * a file's text can be a slice that holds the whole text, so a set of the lines would keep every read of the file whole
 *. This file is in the browser build too, so the hash comes from the caller.
 */
export function wholeLines(text: string, from = 0, once?: Set<string>, key: (line: string) => string = (l) => l): string[] {
  const lines = text.slice(from, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
  return once ? lines.filter((l) => { const k = key(l); if (once.has(k)) return false; once.add(k); return true; }) : lines;
}

/** Of `names`, a deal's files of one kind (`docs`, `checks`) from every PC, and any copy a sync client set aside in a conflict, whatever it was called: "-COMPUTER", " (1)", " - Copy"; sorted, so every PC reads them in one order. */
export const dealFiles = (names: string[], kind: string, dealId: string) => { const of = new RegExp(`^${kind}-.+-${dealId.replace(/[^A-Za-z0-9_]/g, '')}([- ][^/]*)?\\.jsonl$`); return names.filter((n) => of.test(n)).sort(); };

/**
 * Append one or more whole lines. Throws when either copy cannot be written; then neither copy has them.
 * With `keep`, lines the shared folder refuses stay in the local copy for `healOwn` to share later, and the shared
 * folder's error is returned rather than thrown; it still throws, with nothing written, when the local copy cannot be.
 */
type AppendTarget = Pick<Folder, 'append'> & Partial<Pick<Folder, 'read' | 'write' | 'size' | 'modifiedAt'>>;
export function appendOwn(
  shared: AppendTarget, local: Folder | undefined, name: string, text: string, keep = false,
): unknown {
  if (!local) { shared.append(name, text); return; }
  const clean = alreadyCompared(shared, local, name);
  appendLocal(local, name, text);
  if (!keep) { shareOwn(shared, local, name, text); noteComparedIf(clean, shared, local, name); return; }
  try { shared.append(name, text); } catch (e) { return e; }
  noteComparedIf(clean, shared, local, name);
}

/** Per local folder, the files whose last append failed and is not taken back yet: the size in bytes to cut each to. */
const failedAppends = new WeakMap<Folder, Map<string, number>>();
/** Per local folder, the files whose end has been checked in this run of the app. */
const checkedEnds = new WeakMap<Folder, Set<string>>();
/** Per local folder, the files whose durable failure note has been looked for in this run of the app (#749). */
const notesRead = new WeakMap<Folder, Set<string>>();
/** The note beside a local file: the size to cut it back to after a failed append, so a restart still knows (#749). */
const failedNote = (name: string) => `${name}.failed`;

/** The file's bytes as they are on disk. A folder that holds only text (a stand-in) gives its text as UTF-8. */
function bytesOf(folder: Pick<Folder, 'read' | 'readBytes'>, name: string): Uint8Array | null {
  if (folder.readBytes) return folder.readBytes(name);
  const text = folder.read(name);
  return text === null ? null : new TextEncoder().encode(text);
}

/** Cut the file to `size` bytes, every earlier byte kept as it is (#756). A text-only stand-in is rewritten. */
function cutTo(folder: Folder, name: string, size: number) {
  if (folder.truncate) { folder.truncate(name, size); return; }
  const bytes = bytesOf(folder, name) ?? new Uint8Array();
  folder.write(name, new TextDecoder().decode(bytes.subarray(0, size)));
}

/** Remember in memory that a failed append must be cut back to `size` bytes. */
function rememberFailed(local: Folder, name: string, size: number) {
  failedAppends.set(local, (failedAppends.get(local) ?? new Map<string, number>()).set(name, size));
}

/** Keep that in a note beside the file too, for a failed append not cut back, so a restart still knows (#749). */
function keepFailedNote(local: Folder, name: string, size: number) {
  try { local.write(failedNote(name), String(size)); }
  catch (error) { noted(error, `keeping the note of a failed append to ${name}`); }
}

/** The size a failed append is to be cut back to, from memory or from the note a stopped run left. */
function failedSize(local: Folder, name: string): number | undefined {
  const known = failedAppends.get(local)?.get(name);
  if (known !== undefined) return known;
  const read = notesRead.get(local) ?? new Set<string>();
  notesRead.set(local, read);
  if (read.has(name)) return undefined;
  let note: string | null = null;
  try { note = local.size(failedNote(name)) > 0 ? local.read(failedNote(name)) : null; }
  catch (error) {
    noted(error, `reading the note of a failed append to ${name}`);
    return undefined;                                       // looked for again next time
  }
  const size = Number.parseInt(note ?? '', 10);
  read.add(name);
  if (!Number.isInteger(size) || size < 0) return undefined;
  failedAppends.set(local, (failedAppends.get(local) ?? new Map<string, number>()).set(name, size));
  return size;
}

/** The failed append is taken back: its note, if one was kept, is removed. */
function clearFailed(local: Folder, name: string) {
  failedAppends.get(local)?.delete(name);
  try {
    if (local.size(failedNote(name)) <= 0) return;
    if (local.remove) local.remove(failedNote(name)); else local.write(failedNote(name), '');
  } catch (error) { noted(error, `clearing the note of a failed append to ${name}`); }
}

/** The bytes up to the last line end, and so the size to cut a part line off at. */
const wholeLinesSize = (bytes: Uint8Array) => bytes.lastIndexOf(10) + 1;

/**
 * Append to the local copy, whole or not at all (#126). A write that fails part way may leave the start of the text;
 * it is cut off again, so the next line is not glued to it. When it cannot be cut off yet (the disk is still full),
 * no other line is added to that file until it has been, and a note beside the file keeps this through a restart
 * (#749).
 */
export function appendLocal(local: Folder, name: string, text: string) {
  mendLocal(local, name);
  const before = sizeBefore(local, name);
  try { local.append(name, text); }
  catch (error) {
    rememberFailed(local, name, before);
    try { takeBackFailed(local, name); }
    catch (cut) { noted(cut, `cutting back a failed append to ${name}`); keepFailedNote(local, name, before); }
    throw error;
  }
}

/** The size in bytes to cut a failed append back to: -1 for a file there that can be neither measured nor read. */
function sizeBefore(local: Folder, name: string) {
  const size = local.size(name);
  if (size >= 0) return size;
  try { return bytesOf(local, name)?.length ?? 0; } catch (error) { noted(error, `measuring ${name}`); return -1; }
}

/** Make the local copy end where its last whole line ends. Throws when a failed append cannot be taken back. */
function mendLocal(local: Folder, name: string) {
  takeBackFailed(local, name);
  const checked = checkedEnds.get(local) ?? new Set<string>();
  if (checked.has(name)) return;
  // a run that stopped part way through an append (a crash, a power cut) may have left the start of a line
  let bytes: Uint8Array | null;
  try { bytes = bytesOf(local, name); }
  catch (error) {
    noted(error, `reading the end of ${name}`);   // a file held for a moment: the append goes ahead,
    return;                                       // and its end is checked next time
  }
  // a part line found here is cut off before anything is added, or nothing is (this throws when it cannot be cut)
  if (bytes?.length && bytes[bytes.length - 1] !== 10) cutTo(local, name, wholeLinesSize(bytes));
  checkedEnds.set(local, checked.add(name));
}

/** Whether the local copy still holds part of a failed append that could not be taken back yet. */
export const holdsFailedAppend = (local: Folder, name: string) => failedSize(local, name) !== undefined;

/** The local copy's text without what a failed append not yet taken back left in it: only lines that were written. */
export function readOwn(local: Pick<Folder, 'read' | 'readBytes'>, name: string): string | null {
  const size = failedSize(local as Folder, name);
  if (size === undefined) return local.read(name);
  const bytes = bytesOf(local, name);
  if (bytes === null) return null;
  // not measured: only the start of a line is known to be the failed append's
  return new TextDecoder().decode(bytes.subarray(0, size < 0 ? wholeLinesSize(bytes) : size));
}

/** Cut a failed append back off the local copy: sizes are in bytes, as on a disk. Throws when it cannot. */
function takeBackFailed(local: Folder, name: string) {
  const size = failedSize(local, name);
  if (size === undefined) return;
  const bytes = bytesOf(local, name) ?? new Uint8Array();
  const keep = size < 0 ? wholeLinesSize(bytes) : size;
  if (keep < bytes.length) cutTo(local, name, keep);
  clearFailed(local, name);
}

/**
 * The second half of `appendOwn`, for a caller that tells a failed local write from a failed shared one: lines already in the
 * local copy are appended to the shared one. Throws when they cannot be; then they are taken back out of the local copy. With
 * `landed`, a write that fails after all of the text reached the shared copy (a drive that drops mid-write can) counts as written.
 */
export function shareOwn(shared: Pick<Folder, 'append'> & Partial<Pick<Folder, 'read'>>, local: Folder, name: string, text: string, landed = false) {
  try { shared.append(name, text); }
  catch (e) {
    if (landed) { let there: string | null = null; try { there = shared.read?.(name) ?? null; }
    catch (error) {
        noted(error, 'reading the shared file'); // not known: treated as not written
      }
      if (there?.endsWith(text)) return;
    }
    // not shared: taken back out of the local copy, or it would be put back later as something the person was told had failed
    takeBackShared(local, name, text);
    throw e;
  }
}

/**
 * Cut the text a failed shared append had already put in the local copy back off it. When that cannot be done now, the
 * size to cut to is kept durably, so the next heal, even after a restart, cuts it instead of sharing it (#749).
 */
function takeBackShared(local: Folder, name: string, text: string) {
  try {
    const bytes = bytesOf(local, name);
    const tail = new TextEncoder().encode(text);
    const before = (bytes?.length ?? 0) - tail.length;
    if (!bytes || before < 0 || !tail.every((byte, i) => bytes[before + i] === byte)) return;
    try {
      cutTo(local, name, before);
    } catch (error) {
      noted(error, `taking back a failed append to ${name}`);
      rememberFailed(local, name, before);
      keepFailedNote(local, name, before);
    }
  } catch (error) {
    noted(error, `reading ${name} to take back a failed append`);
  }
}

/** Per shared folder, the file's state as it was when this run last compared it whole and found nothing to put back. */
const compared = new WeakMap<object, Map<string, string>>();

/** What the sizes and the shared copy's time say of a file; a shared folder may give no time. */
type Seen = Pick<Folder, 'size' | 'modifiedAt'>;

/** What marks a file as unchanged since it was compared: both sizes and the shared copy's time; null with no time. */
export function statKey(shared: Seen, local: Pick<Folder, 'size'>, name: string): string | null {
  try {
    const at = shared.modifiedAt?.(name);
    return at === undefined ? null : `${shared.size(name)}:${at}:${local.size(name)}`;
  } catch (error) { noted(error, `looking at ${name}`); return null; }
}

/** Whether `unchangedSinceCompared` holds, for a shared folder that may give neither a size nor a time. */
export function alreadyCompared(shared: Partial<Seen>, local: Pick<Folder, 'size'>, name: string) {
  return !!shared.size && unchangedSinceCompared(shared as Seen, local, name);
}

/**
 * After this PC appended a line to both copies: when they were known to agree before it, they agree now, so the file
 * is noted as compared again (otherwise its own write would make the next look read it whole).
 */
export function noteComparedIf(clean: boolean, shared: Partial<Seen>, local: Pick<Folder, 'size'>, name: string) {
  if (clean && shared.size) noteCompared(shared as Seen, local, name);
}

/** Whether this run compared the file whole already and neither copy has changed since (a hint, never a size alone). */
export function unchangedSinceCompared(shared: Seen, local: Pick<Folder, 'size'>, name: string) {
  const key = statKey(shared, local, name);
  return key !== null && compared.get(shared)?.get(name) === key;
}

/** Note that the file has just been compared whole, with the state to recognize it by. */
export function noteCompared(shared: Seen, local: Pick<Folder, 'size'>, name: string) {
  const key = statKey(shared, local, name);
  if (key === null) return;
  compared.set(shared, (compared.get(shared) ?? new Map<string, string>()).set(name, key));
}

/**
 * Put back into the shared copy any line of this PC's own file that the local copy has and the shared copy has lost.
 * The two are compared whole, unless this run did so already and neither has changed since (`whole` compares anyway).
 * With `endTorn`, a last
 * line in the shared copy with no line end is ended: only this PC writes the file, so it is part of a write that failed,
 * and the next line must not be glued onto it.
 */
export function healOwn(
  shared: Pick<Folder, 'append' | 'read' | 'size' | 'modifiedAt'>, local: Folder | undefined,
  name: string, how: { whole?: boolean; endTorn?: boolean } = {},
) {
  if (!local) return;
  try {
    takeBackFailed(local, name);                                     // a failed append is never shared
    if (!how.whole && (local.size(name) < 0 || unchangedSinceCompared(shared, local, name))) return;
    const text = shared.read(name) ?? '';
    const lead = how.endTorn && text && !text.endsWith('\n') ? '\n' : '';
    const mine = wholeLines(local.read(name) ?? '');           // a last line with no end is what a failed write left
    const there = new Set(text.split('\n').filter(Boolean));
    const lost = mine.filter((l) => !there.has(l)); if (lost.length || lead) shared.append(name, lead + (lost.length ? lost.join('\n') + '\n' : ''));
    // a torn end not ended yet is not "compared"
    if (!text || text.endsWith('\n') || lead) noteCompared(shared, local, name);
  } catch (error) { noted(error, 'healing the shared file'); /* tried again at the next read or write */ }
}
