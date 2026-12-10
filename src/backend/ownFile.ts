/**
 * A PC's own append-only file in the shared folder (its notes on a deal's documents, its check log, its conversations),
 * kept whole in two copies: one on this PC and one in the shared folder. A write is never undone: it is either not made
 * or it is a whole line, and a part line is never treated as one. Heal compares the copies line by line and restores
 * the lines either copy lacks (the sync client can lose lines from the shared copy).
 */
import type { FileTail, Folder } from './folder';
import { statKey } from './statKey';
import { chained } from '../domain/errors';
import { noted, notedUnless } from '../ports/errorNotes';

/**
 * The lines of `text` from `from` on that have their line end, without empty ones: a last line with none is still being
 * written or synced, or is what a failed write left, and is not there yet. Given `once`, a line whose key is already in it
 * is left out and the keys of the others are added to it: a line in a file and in a conflict copy of it, or read again,
 * counts once. A set kept across reads should be given a `key` that is not the line itself (a hash): a line split from
 * a file's text can be a slice that holds the whole text, so a set of the lines would keep every read of the file whole
  * . This file is in the browser build too, so the hash comes from the caller.
 */
export function wholeLines(text: string, from = 0, once?: Set<string>, key: (line: string) => string = (l) => l): string[] {
  const lines = text.slice(from, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean);
  if (!once) return lines;
  return lines.filter((line) => {
    const id = key(line);
    if (once.has(id)) return false;
    once.add(id);
    return true;
  });
}

/** A deal's logs of one kind, including conflict copies, in the same order on every PC. */
export function dealFiles(names: string[], kind: string, dealId: string): string[] {
  const id = dealId.replace(/[^A-Za-z0-9_]/g, '');
  const of = new RegExp(`^${kind}-.+-${id}([- ][^/]*)?\\.jsonl$`);
  return names.filter((name) => of.test(name)).sort();
}

type ReadTarget = Pick<Folder, 'read' | 'readTail' | 'readBytes'>;
type Seen = Pick<Folder, 'size' | 'modifiedAt' | 'stat'>;
type AppendTarget = ReadTarget & Pick<Folder, 'append'> & Partial<Seen>;

type AppendMode = 'shared-first' | 'local-first';

/** Each new record commits in the copy its readers use (#2071). */
export function appendOwn(
  shared: AppendTarget, local: Folder | undefined, name: string, text: string, mode: AppendMode = 'shared-first',
): unknown {
  if (!local) {
    // Without a local guard, preserve the plain append's error contract (#2071).
    shared.append(name, text);
    return;
  }
  forgetCompared(shared, name);
  if (mode === 'local-first') return appendLocalFirst(shared, local, name, text);
  shareOwn(shared, name, text);
  copyLocallyAfterCommit(shared, local, name, text);
}

/** The copy this PC's readers use first. A shared refusal is returned for a later heal (#2071). */
function appendLocalFirst(shared: AppendTarget, local: Folder, name: string, text: string): unknown {
  appendLocal(local, name, text);
  try {
    shareOwn(shared, name, text);
  } catch (error) {
    noted(error, `sharing ${name}`);
    return error;
  }
}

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
    noted(error, `appending to ${name} locally`);
    throw error;
  }
}

/** Make the local copy end where its last whole line ends before adding to it (#756). */
function mendLocal(local: Folder, name: string) {
  let tail: FileTail | null;
  try {
    tail = tailOf(local, name);
  } catch (error) {
    throw chained(`reading the end of ${name}`, error);
  }
  if (tail && tail.lineEnd !== tail.size) cutTo(local, name, tail.lineEnd);
}

function tailOf(folder: ReadTarget, name: string): FileTail | null {
  if (folder.readTail) return folder.readTail(name);
  const bytes = bytesOf(folder, name);
  return bytes && { size: bytes.length, lineEnd: bytes.lastIndexOf(10) + 1 };
}

/** An append can throw after every byte reaches disk. Confirm a whole record, not a glued suffix (#2071). */
function landed(folder: Pick<Folder, 'read'>, name: string, text: string): boolean {
  try {
    const contents = folder.read(name) ?? '';
    return contents === text || contents.endsWith(`\n${text}`);
  } catch (error) {
    noted(error, `checking whether the append to ${name} landed`);
    return false;
  }
}

/** Only this copy's current tail decides whether the new lines need a separating mark (#2087). */
function guardedText(shared: ReadTarget, name: string, text: string): string {
  if (!shared.readTail) return torn(shared.read(name) ?? '') ? TORN_MARK + text : text;
  const tail = shared.readTail(name);
  return tail && tail.lineEnd !== tail.size ? TORN_MARK + text : text;
}

/** A shared append that threw but landed still counts as written (#2071). */
export function shareOwn(shared: AppendTarget, name: string, text: string): void {
  const guarded = guardedText(shared, name, text);
  if (!guarded) return;
  try {
    shared.append(name, guarded);
  } catch (error) {
    if (!text || !landed(shared, name, text)) {
      noted(error, `appending to ${name} in the Punchlist folder`);
      throw error;
    }
    noted(error, `appending to ${name} after the shared record landed`);
  }
}

/** What ends a part line in a shared copy, so it never reads as a record, even one that parses (quarantine). */
export const TORN_MARK = ' (incomplete append)\n';

/** How long a compared file is trusted unchanged without a new compare: what the hint can miss is bounded by it. */
const HINT_MS = 60_000;

/** Per shared folder, what a file's sizes and time were when this run last compared it whole and found it in order. */
const compared = new WeakMap<object, Map<string, { key: string; at: number }>>();

function copyKey(folder: Partial<Seen>, name: string): string | null {
  if (folder.stat) return statKey(folder.stat(name));
  const size = folder.size?.(name);
  if (size === undefined || size < 0) return null;
  return `${size}:${folder.modifiedAt?.(name)}`;
}

/** The key is sampled before reading either copy. It can only skip a read-side compare. */
export function compareHint(shared: Partial<Seen>, local: Partial<Seen>, name: string) {
  let key: string | null = null;
  try {
    if (shared.stat || shared.modifiedAt) {
      const there = copyKey(shared, name);
      const here = copyKey(local, name);
      if (there !== null && here !== null) key = `${there}|${here}`;
    }
  } catch (error) {
    notedUnless(error, `looking at ${name}`, 'ENOENT');
  }
  const was = compared.get(shared)?.get(name);
  const age = was ? Date.now() - was.at : HINT_MS;
  return { key, same: key !== null && was?.key === key && age >= 0 && age < HINT_MS };
}

/** Note that the file was just compared whole, and was in order, with the key it had when the compare began. */
export function noteCompared(shared: object, name: string, key: string | null) {
  if (key === null) return;
  const files = compared.get(shared) ?? new Map<string, { key: string; at: number }>();
  compared.set(shared, files.set(name, { key, at: Date.now() }));
}

/** The file is not known to be in order. */
export function forgetCompared(shared: object, name: string) {
  compared.get(shared)?.delete(name);
}

/** The complete, unmarked lines of one copy that the other lacks, each with its line end. */
function linesLost(source: string, target: string): string {
  const seen = new Set(wholeLines(target));
  const mark = TORN_MARK.trimEnd();
  const lost = wholeLines(source).filter((line) => !line.endsWith(mark) && !seen.has(line));
  return lost.length ? `${lost.join('\n')}\n` : '';
}

const torn = (text: string) => text !== '' && !text.endsWith('\n');

/** A shared commit survives local failure unless a concurrent replacement glued the shared line (#2087). */
function copyLocallyAfterCommit(shared: AppendTarget, local: Folder, name: string, text: string): void {
  try {
    appendLocal(local, name, text);
  } catch (error) {
    noted(error, `copying the shared record to ${name} locally`);
    if (sharedLineMissing(shared, name, text)) throw chained(`the shared record in ${name} is not whole`, error);
  }
}

/** A failed verification read is not evidence that a completed shared write was lost. */
function sharedLineMissing(shared: AppendTarget, name: string, text: string): boolean {
  try {
    return !wholeLines(shared.read(name) ?? '').includes(text.slice(0, -1));
  } catch (error) {
    noted(error, `checking the shared record in ${name} after a local failure`);
    return false;
  }
}

/** A local read failure does not stop a shared commit, but the copies are not known to agree (#2071). */
function localText(local: Folder, name: string): string | undefined {
  try {
    return local.read(name) ?? '';
  } catch (error) {
    noted(error, `reading the local copy of ${name}`);
    return undefined;
  }
}

/**
 * Compare whole lines in both directions. A restore uses the same tail guard as a new append (#2087).
 * Only an unchanged read can establish a hint under the key sampled before the compare.
 */
export function healOwn(
  shared: AppendTarget, local: Folder | undefined, name: string, how: { whole?: boolean } = {},
): void {
  if (!local) return;
  try {
    const hint = compareHint(shared, local, name);
    if (!how.whole && hint.same) return;
    forgetCompared(shared, name);
    const there = shared.read(name) ?? '';
    const mine = localText(local, name);
    const restore = mine === there ? '' : linesLost(mine ?? '', there);
    const backfill = mine === undefined || mine === there ? '' : linesLost(there, mine);
    if (restore || torn(there)) restoreShared(shared, name, restore);
    if (backfill) appendLocal(local, name, backfill);
    if (!restore && !backfill && !torn(there) && mine !== undefined) noteCompared(shared, name, hint.key);
  } catch (error) {
    noted(error, 'healing the shared file');
  }
}

/** A refusal to restore the shared copy cannot block an independent local backfill. */
function restoreShared(shared: AppendTarget, name: string, restore: string): void {
  try {
    shareOwn(shared, name, restore);
  } catch (error) {
    noted(error, `restoring the shared copy of ${name}`);
  }
}
