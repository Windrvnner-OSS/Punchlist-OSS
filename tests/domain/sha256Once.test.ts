import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { sha256 } from '../../src/domain/sha256';

/** Files that hash with Node's `createHash` on purpose: the document journal needs a digest it can copy mid-stream. */
const OWN_HASH = new Set([
  'src/domain/sha256.ts', 'src/backend/documentJournal.ts', 'src/backend/documentJournalLines.ts',
]);

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(at);
    return /\.(ts|mjs)$/.test(entry.name) ? [at] : [];
  });
}

/** #2275: one SHA-256 primitive, so the digest forms and truncations are written once */
it('hashes through domain/sha256 everywhere but the files that need their own digest', () => {
  const direct = sources('src').filter((file) => !OWN_HASH.has(file.split(path.sep).join('/')))
    .filter((file) => /createHash\(\s*['"]sha256['"]\s*\)/.test(fs.readFileSync(file, 'utf8')));
  expect(direct).toEqual([]);
});

it('keeps the digest forms the callers use', () => {
  expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(sha256('abc', 'hex', 16)).toBe('ba7816bf8f01cfea');
  expect(sha256('abc', 'base64')).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  expect(Buffer.from(sha256('abc', 'raw', 4)).readUInt32BE(0)).toBe(0xba7816bf);
});
