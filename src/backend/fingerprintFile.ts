
import { noted } from '../ports/errorNotes';
import type { FileStat } from './statKey';

/**
 * The file fingerprint cache as it is kept on disk (`hashes.json`, and `hashes-new.jsonl` between whole writes):
 * path → [size, modified time, change time, inode, hash]. Each folder's path is written once and entries point to it.
 * A hash is
 * written in base64url (43 characters, the same 32 bytes), so an entry is less than half the size of one with
 * full paths and hex. The whole file holds at most `limits.fingerprintBytes`; over that,
 * the entries learned longest ago are dropped (Decision: drop the oldest), and the files they were for are read again.
 */
export interface Fingerprint extends FileStat { hash: string }
export type Fingerprints = Record<string, Fingerprint>;

const packedHash = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');
const unpackedHash = (packed: string) => Buffer.from(packed, 'base64url').toString('hex');
const listOf = ({ size, mtimeMs, ctimeMs, ino, hash }: Fingerprint) => [size, mtimeMs, ctimeMs, ino, packedHash(hash)];

/** A sha-256 hash in base64url: 32 bytes are 43 characters, so anything else is no hash. */
const packedHashShape = /^[A-Za-z0-9_-]{43}$/;

function entryOf(value: unknown): Fingerprint | null {
  if (!Array.isArray(value) || value.length !== 5) return null;
  const [size, mtimeMs, ctimeMs, ino, hash] = value;
  if (typeof size !== 'number' || typeof mtimeMs !== 'number') return null;
  if (typeof ctimeMs !== 'number' || typeof ino !== 'number') return null;
  if (typeof hash !== 'string' || !packedHashShape.test(hash)) return null;
  const hex = unpackedHash(hash);
  // Only the canonical spelling is a hash.
  return packedHash(hex) === hash ? { size, mtimeMs, ctimeMs, ino, hash: hex } : null;
}

/** One fingerprint learned just now, as the line added to `hashes-new.jsonl`. */
export function fingerprintLine(abs: string, entry: Fingerprint): string {
  return JSON.stringify([abs, ...listOf(entry)]) + '\n';
}

/** A line of `hashes-new.jsonl`, or null for one cut short by a close. */
export function readFingerprintLine(line: string): [string, Fingerprint] | null {
  if (!line.trim()) return null; // no line yet is no fingerprint, not a damaged one
  try {
    const [abs, ...rest] = JSON.parse(line) as unknown[];
    const entry = entryOf(rest);
    return typeof abs === 'string' && entry ? [abs, entry] : null;
  } catch (error) {
    noted(error, 'reading a hash line');
    return null;
  }
}

/** A path split after its last separator: the folder (kept once for all its files, with its separator) and the name. */
function splitPath(abs: string): [string, string] {
  const at = Math.max(abs.lastIndexOf('/'), abs.lastIndexOf('\\')) + 1;
  return [abs.slice(0, at), abs.slice(at)];
}

/** The text of `hashes.json`; a file that cannot be read is no fingerprints, and its files are worked out again. */
export function unpackFingerprints(text: string): Fingerprints {
  const all: Fingerprints = {};
  if (!text.trim()) return all; // no file yet is no fingerprints, not a damaged file
  try {
    const { dirs, entries } = JSON.parse(text) as { dirs: unknown[]; entries: unknown[] };
    for (const [at, name, ...rest] of entries as unknown[][]) {
      const dir = dirs[at as number];
      const entry = entryOf(rest);
      if (typeof dir === 'string' && typeof name === 'string' && entry) all[dir + name] = entry;
    }
  } catch (error) { noted(error, 'reading the saved hashes'); /* worked out again */ }
  return all;
}

const emptyFile = '{"dirs":[],"entries":[]}';

/**
 * The text to write and the entries it holds: all of them when they fit `capBytes`, else the newest that do.
 * Entries are in the order they were learned, so the dropped ones come from the front. The file is a table of the
 * folders and the entries, each pointing at its folder by position, so a folder's path is written once. The table
 * is numbered in the order the newest-first walk meets folders, which lets the walk know every entry's exact size.
 */
export function packFingerprints(all: Fingerprints, capBytes: number): { text: string; kept: Fingerprints } {
  const paths = Object.keys(all);
  const dirs = new Map<string, number>();
  const parts: string[] = [];
  let size = Buffer.byteLength(emptyFile);
  let first = paths.length;
  while (first > 0) {
    const [dir, name] = splitPath(paths[first - 1] as string);
    const at = dirs.get(dir) ?? dirs.size;
    const dirCost = dirs.has(dir) ? 0 : Buffer.byteLength(JSON.stringify(dir)) + (dirs.size > 0 ? 1 : 0);
    const part = JSON.stringify([at, name, ...listOf(all[paths[first - 1] as string] as Fingerprint)]);
    const next = size + dirCost + Buffer.byteLength(part) + (parts.length > 0 ? 1 : 0);
    if (next > capBytes) break;
    dirs.set(dir, at);
    parts.push(part);
    size = next;
    first--;
  }
  const kept = first === 0 ? all : Object.fromEntries(paths.slice(first).map((abs) => [abs, all[abs] as Fingerprint]));
  return { text: `{"dirs":${JSON.stringify([...dirs.keys()])},"entries":[${parts.reverse().join(',')}]}`, kept };
}

/** A fingerprint worked out now: it goes last, so a file learned again is the newest, not the oldest. */
export function relearn(all: Fingerprints, abs: string, entry: Fingerprint): void {
  delete all[abs];
  all[abs] = entry;
}

/** What the fingerprint store reads and writes: the PC's local folder. */
interface FingerprintFolder {
  read(name: string): string | null;
  append(name: string, text: string): void;
  write(name: string, text: string): void;
}

/** A file the folder cannot read just now is read as empty: the fingerprints are a cache, worked out again. */
function textOf(local: FingerprintFolder, name: string): string {
  try {
    return local.read(name) ?? '';
  } catch (error) {
    noted(error, 'reading the hash file');
    return '';
  }
}

/**
 * The fingerprints of a PC: read once at the start (the whole file, then the lines learned since it was written),
 * added to as files are worked out, and written whole every 200 new ones, or when forced. A write that fails, or an
 * append that fails, is worked out again next time.
 */
export function fingerprintStore(local: FingerprintFolder, capBytes: () => number) {
  let all = unpackFingerprints(textOf(local, 'hashes.json'));
  const pending = textOf(local, 'hashes-new.jsonl');
  for (const line of pending.split('\n')) {
    const earlier = readFingerprintLine(line);
    if (earlier) relearn(all, earlier[0], earlier[1]);
  }
  let unsaved = 0;
  // A line cut short by a close has no newline: the next line starts apart from it instead of joining it.
  let lead = pending !== '' && !pending.endsWith('\n') ? '\n' : '';
  return {
    get: (abs: string): Fingerprint | undefined => all[abs],
    all: (): Fingerprints => all,
    forget(abs: string): void {
      if (!all[abs]) return;
      delete all[abs];
      unsaved++;
    },
    learned(abs: string, entry: Fingerprint): void {
      relearn(all, abs, entry);
      unsaved++;
      try {
        local.append('hashes-new.jsonl', lead + fingerprintLine(abs, entry));
        lead = '';
      } catch (error) {
        lead = '\n';
        noted(error, 'saving a hash');
      }
    },
    save(force = false): void {
      if (!unsaved || (!force && unsaved < 200)) return;
      unsaved = 0;
      try {
        const { text, kept } = packFingerprints(all, capBytes());
        local.write('hashes.json', text);
        local.write('hashes-new.jsonl', '');
        all = kept;
      } catch (error) { noted(error, 'packing the hashes'); /* worked out again next time */ }
    },
  };
}
