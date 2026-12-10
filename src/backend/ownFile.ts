/**
 * Helpers for append-only files. An appended record is either not made or is a whole line. A part line is
 * never treated as a record, even if it parses. Checks, conversations and document observations use sealed saves.
 */
import type { Folder } from './logRepository';
import { chained } from '../domain/errors';
import { noted, notedUnless } from '../ports/errorNotes';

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

/** Per local folder, the files whose end has been checked in this run of the app. */
const checkedEnds = new WeakMap<Folder, Set<string>>();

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

/** Append a complete record or leave a fragment for the next append to cut (#2071). */
export function appendLocal(local: Folder, name: string, text: string): void {
  mendLocal(local, name);
  try {
    local.append(name, text);
  } catch (error) {
    if (landed(local, name, text)) {
      noted(error, `appending to ${name} after the local record landed`);
      return;
    }
    checkedEnds.get(local)?.delete(name);
    throw error;
  }
}

/** Make the local copy end where its last whole line ends before adding to it (#756). */
function mendLocal(local: Folder, name: string) {
  const checked = checkedEnds.get(local) ?? new Set<string>();
  if (checked.has(name)) return;
  let bytes: Uint8Array | null;
  try {
    bytes = bytesOf(local, name);
  } catch (error) {
    throw chained(`reading the end of ${name}`, error);
  }
  if (bytes?.length && bytes[bytes.length - 1] !== 10) cutTo(local, name, bytes.lastIndexOf(10) + 1);
  checkedEnds.set(local, checked.add(name));
}

/** An append can throw after every byte reaches disk. New records are identified by their full text (#2071). */
function landed(folder: Pick<Folder, 'read'>, name: string, text: string): boolean {
  try {
    return folder.read(name)?.endsWith(text) ?? false;
  } catch (error) {
    noted(error, `checking whether the append to ${name} landed`);
    return false;
  }
}

/** A shared append that threw but landed still counts as written (#2071). */
export function shareOwn(shared: Pick<Folder, 'append' | 'read'>, name: string, text: string): void {
  try {
    shared.append(name, text);
  } catch (error) {
    if (!landed(shared, name, text)) throw error;
    noted(error, `appending to ${name} after the shared record landed`);
  }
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
    // The time probe also detects an absent own file, without a separate size probe (#2071).
    const at = shared.modifiedAt?.(name);
    if (at === undefined) return null;
    const size = shared.size(name);
    if (size < 0) return null;
    const mineSize = local.size(name);
    const mine = mineSize < 0 ? undefined : (local as Partial<Seen>).modifiedAt?.(name);   // an absent file has no time
    return `${size}:${at}:${mineSize}:${mine}`;
  } catch (error) {
    notedUnless(error, `looking at ${name}`, 'ENOENT');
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
