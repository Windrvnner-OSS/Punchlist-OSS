/**
 * The file fingerprint cache as it is kept on disk (`hashes.json`, and `hashes-new.jsonl` between whole writes):
 * path → [size, modified time, hash]. A hash is written in base64 (43 characters, the same 32 bytes), so an entry is
 * about a fifth smaller than with names and hex. The whole file holds at most `limits.fingerprintBytes`; over that,
 * the entries learned longest ago are dropped (Decision: drop the oldest), and the files they were for are read again.
 */
export interface Fingerprint { size: number; mtimeMs: number; hash: string }
export type Fingerprints = Record<string, Fingerprint>;

const packedHash = (hex: string) => Buffer.from(hex, 'hex').toString('base64url');
const unpackedHash = (packed: string) => Buffer.from(packed, 'base64url').toString('hex');
const listOf = ({ size, mtimeMs, hash }: Fingerprint) => [size, mtimeMs, packedHash(hash)];

function entryOf(value: unknown): Fingerprint | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [size, mtimeMs, hash] = value;
  if (typeof size !== 'number' || typeof mtimeMs !== 'number' || typeof hash !== 'string') return null;
  return { size, mtimeMs, hash: unpackedHash(hash) };
}

/** One fingerprint learned just now, as the line added to `hashes-new.jsonl`. */
export function fingerprintLine(abs: string, entry: Fingerprint): string {
  return JSON.stringify([abs, ...listOf(entry)]) + '\n';
}

/** A line of `hashes-new.jsonl`, or null for one cut short by a close. */
export function readFingerprintLine(line: string): [string, Fingerprint] | null {
  try {
    const [abs, ...rest] = JSON.parse(line) as unknown[];
    const entry = entryOf(rest);
    return typeof abs === 'string' && entry ? [abs, entry] : null;
  } catch {
    return null;
  }
}

/** The text of `hashes.json`; a file that cannot be read is no fingerprints, and its files are worked out again. */
export function unpackFingerprints(text: string): Fingerprints {
  const all: Fingerprints = {};
  try {
    for (const [abs, value] of Object.entries(JSON.parse(text) as Record<string, unknown>)) {
      const entry = entryOf(value);
      if (entry) all[abs] = entry;
    }
  } catch { /* worked out again */ }
  return all;
}

/**
 * The text to write and the entries it holds: all of them when they fit `capBytes`, else the newest that do (the
 * newest always stays). Entries are in the order they were learned, so the dropped ones come from the front.
 */
export function packFingerprints(all: Fingerprints, capBytes: number): { text: string; kept: Fingerprints } {
  const paths = Object.keys(all);
  const parts = paths.map((abs) => `${JSON.stringify(abs)}:${JSON.stringify(listOf(all[abs] as Fingerprint))}`);
  let size = 2;
  let first = paths.length;
  while (first > 0) {
    const next = size + Buffer.byteLength(parts[first - 1] as string) + 1;
    if (next > capBytes && first < paths.length) break;
    size = next;
    first--;
  }
  const kept = first === 0 ? all : Object.fromEntries(paths.slice(first).map((abs) => [abs, all[abs] as Fingerprint]));
  return { text: `{${parts.slice(first).join(',')}}`, kept };
}

/** A fingerprint worked out now: it goes last, so a file learned again is the newest, not the oldest. */
export function relearn(all: Fingerprints, abs: string, entry: Fingerprint): void {
  delete all[abs];
  all[abs] = entry;
}
