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
import { chained } from '../domain/errors';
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
  const clean = compareHint(shared, local, name).same;
  const before = appendLocal(local, name, text);
  if (!keep) {
    shareOwn(shared, local, name, text, false, before);
    noteComparedIf(clean, shared, local, name);
    return;
  }
  try { shared.append(name, text); } catch (e) { return e; }
  noteComparedIf(clean, shared, local, name);
}

/** A failed append not taken back yet: the size in bytes to cut the file to, and the text that was being appended. */
interface Failed { size: number; text: string }
/** Per local folder, the files whose last append failed and is not taken back yet. */
const failedAppends = new WeakMap<Folder, Map<string, Failed>>();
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
  if (folder.truncate) {
    folder.truncate(name, size);
    return;
  }
  const bytes = bytesOf(folder, name) ?? new Uint8Array();
  folder.write(name, new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, size)));
}

/** Remember in memory that a failed append of `text` must be cut back to `size` bytes. */
function rememberFailed(local: Folder, name: string, failed: Failed) {
  failedAppends.set(local, (failedAppends.get(local) ?? new Map<string, Failed>()).set(name, failed));
}

/** Keep that in a note beside the file too, for a failed append not cut back, so a restart still knows (#749). */
function keepFailedNote(local: Folder, name: string, failed: Failed) {
  try {
    local.write(failedNote(name), JSON.stringify(failed));
  } catch (error) {
    noted(error, `keeping the note of a failed append to ${name}`);
  }
}

/** The failed append to cut back, from memory or from the note a stopped run left. */
function failedOf(local: Folder, name: string): Failed | undefined {
  const known = failedAppends.get(local)?.get(name);
  if (known) return known;
  const read = notesRead.get(local) ?? new Set<string>();
  notesRead.set(local, read);
  if (read.has(name)) return undefined;
  let note: string | null = null;
  try { note = local.read(failedNote(name)) || null; }   // a stat that fails reads as absent, so the note is read
  catch (error) {
    // not known whether a failed append is waiting: nothing is shared or added until it is (looked for again next time)
    throw chained(`reading the note of a failed append to ${name}`, error);
  }
  read.add(name);
  const failed = parseFailed(note);
  if (failed) rememberFailed(local, name, failed);
  return failed;
}

/** A note's content, or undefined when it is not one. */
function parseFailed(note: string | null): Failed | undefined {
  try {
    const failed = JSON.parse(note ?? 'null');
    return Number.isInteger(failed?.size) && typeof failed?.text === 'string' ? failed : undefined;
  } catch (error) {
    noted(error, 'reading a note of a failed append');
    return undefined;
  }
}

/** The failed append is taken back: its note, if one was kept, is removed. Throws when it cannot be. */
function clearFailed(local: Folder, name: string) {
  try {
    if (local.read(failedNote(name))) {
      if (local.remove) local.remove(failedNote(name)); else local.write(failedNote(name), '');
    }
  } catch (error) {
    // kept in memory too: no line is added until the note is gone, or a retry of the same text would match it
    throw chained(`clearing the note of a failed append to ${name}`, error);
  }
  failedAppends.get(local)?.delete(name);
}

/** The bytes up to the last line end, and so the size to cut a part line off at. */
const wholeLinesSize = (bytes: Uint8Array) => bytes.lastIndexOf(10) + 1;

/**
 * Append to the local copy, whole or not at all (#126). A write that fails part way may leave the start of the text;
 * it is cut off again, so the next line is not glued to it. When it cannot be cut off yet (the disk is still full),
 * no other line is added to that file until it has been, and a note beside the file keeps this through a restart
 * (#749).
 */
export function appendLocal(local: Folder, name: string, text: string): number {
  mendLocal(local, name);
  const before = sizeBefore(local, name);
  try { local.append(name, text); }
  catch (error) {
    const failed = { size: before, text };
    rememberFailed(local, name, failed);
    try { takeBackFailed(local, name); }
    catch (cut) { noted(cut, `cutting back a failed append to ${name}`); keepFailedNote(local, name, failed); }
    throw error;
  }
  return before;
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
    // a file held for a moment: nothing is added to a file whose end is not known (it could be glued on)
    throw chained(`reading the end of ${name}`, error);
  }
  // a part line found here is cut off before anything is added, or nothing is (this throws when it cannot be cut)
  if (bytes?.length && bytes[bytes.length - 1] !== 10) cutTo(local, name, wholeLinesSize(bytes));
  checkedEnds.set(local, checked.add(name));
}

/** Whether the local copy still holds part of a failed append that could not be taken back yet. */
export function holdsFailedAppend(local: Folder, name: string): boolean {
  try { return failedOf(local, name) !== undefined; }
  catch (error) { noted(error, `looking for a failed append to ${name}`); return true; }   // not known: kept as held
}

/** The local copy's text without what a failed append not yet taken back left in it: only lines that were written. */
export function readOwn(local: Pick<Folder, 'read' | 'readBytes'>, name: string): string | null {
  const failed = failedOf(local as Folder, name);
  if (!failed) return local.read(name);
  const bytes = bytesOf(local, name);
  if (bytes === null) return null;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, sizeToKeep(bytes, failed)));
}

/**
 * Where a failed append's leftovers begin: its recorded size, when the bytes there are the start of the text that was
 * being appended (a note that outlived its failure, then more lines, must never cut those); otherwise the file is left
 * as it is. A size that was not measured (-1) means only the start of a line is known to be the failed append's.
 */
function sizeToKeep(bytes: Uint8Array, failed: Failed): number {
  if (failed.size < 0) return wholeLinesSize(bytes);
  const tail = bytes.subarray(failed.size);
  const text = new TextEncoder().encode(failed.text);
  return tail.length <= text.length && tail.every((byte, i) => byte === text[i]) ? failed.size : bytes.length;
}

/** Cut a failed append back off the local copy: sizes are in bytes, as on a disk. Throws when it cannot. */
function takeBackFailed(local: Folder, name: string) {
  const failed = failedOf(local, name);
  if (!failed) return;
  const bytes = bytesOf(local, name) ?? new Uint8Array();
  const keep = sizeToKeep(bytes, failed);
  if (keep < bytes.length) cutTo(local, name, keep);
  clearFailed(local, name);
}

/**
 * The second half of `appendOwn`, for a caller that tells a failed local write from a failed shared one: lines already in the
 * local copy are appended to the shared one. Throws when they cannot be; then they are taken back out of the local copy. With
 * `landed`, a write that fails after all of the text reached the shared copy (a drive that drops mid-write can) counts as written.
 */
export function shareOwn(
  shared: Pick<Folder, 'append'> & Partial<Pick<Folder, 'read'>>, local: Folder, name: string, text: string,
  landed = false, before?: number,
) {
  try { shared.append(name, text); }
  catch (e) {
    if (landed) { let there: string | null = null; try { there = shared.read?.(name) ?? null; }
    catch (error) {
        noted(error, 'reading the shared file'); // not known: treated as not written
      }
      if (there?.endsWith(text)) return;
    }
    // not shared: taken back out of the local copy, or it would be put back later as something the person was told had failed
    takeBackShared(local, name, text, before);
    throw e;
  }
}

/**
 * Cut the text a failed shared append had already put in the local copy back off it. `before` is the local size the
 * append started from; when it is not known it is found from the file's end. When the cut cannot be done now, the size
 * to cut to is kept durably, so the next heal, even after a restart, cuts it instead of sharing it (#749).
 */
function takeBackShared(local: Folder, name: string, text: string, before?: number) {
  const failed = { size: before ?? sizeOfTailBefore(local, name, text), text };
  rememberFailed(local, name, failed);
  try { takeBackFailed(local, name); }
  catch (error) {
    noted(error, `taking back a failed append to ${name}`);
    keepFailedNote(local, name, failed);
  }
}

/** The size the local copy had before `text` was added at its end; -1 when that cannot be told. */
function sizeOfTailBefore(local: Folder, name: string, text: string): number {
  try { return (bytesOf(local, name)?.length ?? 0) - new TextEncoder().encode(text).length; }
  catch (error) { noted(error, `reading ${name} to take back a failed append`); return -1; }
}

/** What ends a part line in a shared copy, so it never reads as a record, even one that parses (quarantine). */
export const TORN_MARK = ' (incomplete append)\n';

/** How long a compared file is trusted unchanged without a new compare: what the hint can miss is bounded by it. */
const HINT_MS = 60_000;

/** Per shared folder, what a file's sizes and time were when this run last compared it whole and found it in order. */
const compared = new WeakMap<object, Map<string, { key: string; at: number }>>();

/** What the sizes and the shared copy's time say of a file; a shared folder may give no time. */
type Seen = Pick<Folder, 'size' | 'modifiedAt'>;

/** What marks a file as unchanged: both sizes and the shared copy's time. Null for no file, or no time. */
export function statKey(shared: Seen, local: Pick<Folder, 'size'>, name: string): string | null {
  try {
    const size = shared.size(name);
    const at = size < 0 ? undefined : shared.modifiedAt?.(name);
    if (at === undefined) return null;
    const mineSize = local.size(name);
    const mine = mineSize < 0 ? undefined : (local as Partial<Seen>).modifiedAt?.(name);   // an absent file has no time
    return `${size}:${at}:${mineSize}:${mine}`;
  } catch (error) {
    noted(error, `looking at ${name}`);
    return null;
  }
}

/**
 * Whether this run compared the file whole a short while ago and neither copy has changed since, and the key to note
 * if it is compared again. A hint, never a size alone: it expires, and it is dropped when a heal fails or writes.
 */
export function compareHint(shared: Partial<Seen>, local: Pick<Folder, 'size'>, name: string) {
  const key = shared.size ? statKey(shared as Seen, local, name) : null;
  const was = compared.get(shared)?.get(name);
  const age = was ? Date.now() - was.at : HINT_MS;         // a clock moved back gives a negative age: expired
  return { key, same: key !== null && was?.key === key && age >= 0 && age < HINT_MS };
}

/** Note that the file was just compared whole, and was in order, with the key it had when the compare began. */
export function noteCompared(shared: object, name: string, key: string | null, at = Date.now()) {
  if (key === null) return;
  const files = compared.get(shared) ?? new Map<string, { key: string; at: number }>();
  compared.set(shared, files.set(name, { key, at }));
}

/** The file is not known to be in order. */
export function forgetCompared(shared: object, name: string) {
  compared.get(shared)?.delete(name);
}

/**
 * After this PC appended a line to both copies: when they were known to agree just before, they agree now, so the
 * file is noted again under its new key (otherwise its own write would make the next look read it whole). The time
 * of the last whole compare is kept, so appending never extends how long the hint is trusted.
 */
export function noteComparedIf(clean: boolean, shared: Partial<Seen>, local: Pick<Folder, 'size'>, name: string) {
  const at = compared.get(shared)?.get(name)?.at;
  if (clean && shared.size && at !== undefined) noteCompared(shared, name, statKey(shared as Seen, local, name), at);
}

/** The whole lines of the local text that the shared text lacks, each with its line end. */
function linesLost(mine: string, there: string): string {
  const seen = new Set(wholeLines(there));
  const lost = wholeLines(mine).filter((l) => !seen.has(l));
  return lost.length ? `${lost.join('\n')}\n` : '';
}

/**
 * Put back into the shared copy any line of this PC's own file that the local copy has and the shared copy has lost.
 * The two are compared whole, unless this run did so a short while ago and neither has changed since (`whole`
 * compares anyway). A last line in the shared copy with no line end is ended: only this PC writes the file, so it is
 * part of a write that failed, and the next line must not be glued onto it.
 */
export function healOwn(
  shared: Pick<Folder, 'append' | 'read' | 'size' | 'modifiedAt'>, local: Folder | undefined,
  name: string, how: { whole?: boolean } = {},
) {
  if (!local) return;
  try {
    takeBackFailed(local, name);                                     // a failed append is never shared
    if (!how.whole && local.size(name) < 0) return;                 // nothing of ours to put back
    const hint = compareHint(shared, local, name);
    if (!how.whole && hint.same) return;
    const text = shared.read(name) ?? '';
    const lead = text && !text.endsWith('\n') ? TORN_MARK : '';
    const lines = linesLost(local.read(name) ?? '', text);   // a part line there is not seen: it is restored whole
    if (lead || lines) shared.append(name, lead + lines);
    // after a write of ours the file is looked at again next time; so it is after a failure
    if (lead || lines) forgetCompared(shared, name); else noteCompared(shared, name, hint.key);
  } catch (error) {
    noted(error, 'healing the shared file');                         // tried again at the next read or write
    forgetCompared(shared, name);
  }
}
