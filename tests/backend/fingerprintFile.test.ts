// @vitest-environment node
import { deepStrictEqual } from 'node:assert';
import { hash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  fingerprintLine, fingerprintStore, packFingerprints, readFingerprintLine, relearn, unpackFingerprints,
  type Fingerprints,
} from '../../src/backend/fingerprintFile';

const hashOf = (n: number) => hash('sha256', `file-${n}`);
function entries(count: number): Fingerprints {
  const all: Fingerprints = {};
  for (let n = 0; n < count; n++) {
    const abs = `C:\\Deals\\Example\\Data Room\\${n % 40}\\Document ${n}.pdf`;
    all[abs] = { size: 10_000 + n, mtimeMs: 1_733_500_000_000.5 + n, ctimeMs: 3.5, ino: 42, hash: hashOf(n) };
  }
  return all;
}

it('round-trips every entry exactly, with the hash written shorter than hex', () => {
  const all = entries(50);
  const { text } = packFingerprints(all, 1_000_000);
  expect(unpackFingerprints(text)).toEqual(all);
  const written = JSON.parse(text);
  expect(written.dirs).toHaveLength(40);
  expect(written.entries[0]).toHaveLength(7);
  expect(written.entries[0][6]).toHaveLength(43);
  expect(text.split('Data Room').length - 1).toBe(40);
});

it('writes a learned line as a list and reads it back', () => {
  const entry = { size: 7, mtimeMs: 12.5, ctimeMs: 3.5, ino: 42, hash: hashOf(1) };
  expect(readFingerprintLine(fingerprintLine('C:\\a.pdf', entry))).toEqual(['C:\\a.pdf', entry]);
  expect(readFingerprintLine('{"cut":')).toBeNull();
});

describe('drops the oldest-learned entries of 400,000 to fit a cap', { concurrent: false, shuffle: false }, () => {
  const cap = 20_000_000;
  let all: Fingerprints;
  let packed: ReturnType<typeof packFingerprints>;
  beforeAll(() => { all = entries(400_000); });

  it('keeps the newest entries in original order without exceeding the cap', () => {
    packed = packFingerprints(all, cap);
    expect(Buffer.byteLength(packed.text)).toBeLessThanOrEqual(cap);
    const keys = Object.keys(all);
    const keptKeys = Object.keys(packed.kept);
    expect(keptKeys.length).toBeGreaterThan(190_000);
    expect(keptKeys.length).toBeLessThan(400_000);
    deepStrictEqual(keptKeys, keys.slice(keys.length - keptKeys.length));
  });

  it('decodes every kept fingerprint exactly', () => {
    deepStrictEqual(unpackFingerprints(packed.text), packed.kept);
  });
});

it('leaves everything alone when it is under the cap', () => {
  const all = entries(1_000);
  expect(packFingerprints(all, 100_000_000).kept).toBe(all);
});

it('holds exactly what fits the cap, to the byte, and nothing when no entry fits', () => {
  const all = entries(2);
  const { text } = packFingerprints(all, 1_000_000);
  const size = Buffer.byteLength(text);
  expect(Object.keys(packFingerprints(all, size).kept)).toHaveLength(2);
  expect(Object.keys(packFingerprints(all, size - 1).kept)).toHaveLength(1);
  expect(packFingerprints(all, 10)).toEqual({ text: '{"dirs":[],"entries":[]}', kept: {} });
});

it('rejects a hash spelled with stray trailing bits', () => {
  const all = { a: { size: 1, mtimeMs: 2, ctimeMs: 3.5, ino: 42, hash: '0'.repeat(64) } };
  const packed = JSON.parse(packFingerprints(all, 1_000).text);
  packed.entries[0][6] = `${packed.entries[0][6].slice(0, -1)}B`;
  expect(unpackFingerprints(JSON.stringify(packed))).toEqual({});
});

it('reads a damaged file as nothing, to be worked out again', () => {
  expect(unpackFingerprints('{"cut":')).toEqual({});
  expect(unpackFingerprints('{"dirs":[],"entries":[[0,"a",1,2]]}')).toEqual({});
});

it('moves a fingerprint learned again to the end, so it is the newest', () => {
  const all = entries(3);
  const [first, second, third] = Object.keys(all) as [string, string, string];
  relearn(all, first, { size: 1, mtimeMs: 2, ctimeMs: 3.5, ino: 42, hash: hashOf(99) });
  expect(Object.keys(all)).toEqual([second, third, first]);
});

it('rejects an entry whose hash is not a 43-character sha-256 in base64url', () => {
  expect(unpackFingerprints('{"dirs":["d\\\\"],"entries":[[0,"a",1,2,"!!!"],[0,"b",1,2,"AA"]]}')).toEqual({});
});

function memoryLocal() {
  const files = new Map<string, string>();
  return {
    files,
    read: (name: string) => files.get(name) ?? null,
    append: (name: string, text: string) => { files.set(name, (files.get(name) ?? '') + text); },
    write: (name: string, text: string) => { files.set(name, text); },
  };
}

it('writes the whole file under its cap, and holds only what it wrote', () => {
  const local = memoryLocal();
  const cap = { bytes: 100_000_000 };
  const store = fingerprintStore(local, () => cap.bytes);
  for (let n = 0; n < 1_000; n++) {
    store.learned(`C:\\room\\${n}.pdf`, { size: n, mtimeMs: n + 0.5, ctimeMs: 3.5, ino: 42, hash: hashOf(n) });
  }
  cap.bytes = 20_000;
  store.save(true);
  expect(Buffer.byteLength(local.files.get('hashes.json') ?? '')).toBeLessThanOrEqual(20_000);
  const kept = Object.keys(store.all());
  expect(kept.length).toBeLessThan(1_000);
  expect(kept.at(-1)).toBe('C:\\room\\999.pdf');
  expect(store.get('C:\\room\\0.pdf')).toBeUndefined();
  expect(local.files.get('hashes-new.jsonl')).toBe('');
  expect(Object.keys(fingerprintStore(local, () => cap.bytes).all())).toEqual(kept);
});

it('reads back the lines learned after the last whole write, newest last', () => {
  const local = memoryLocal();
  const first = fingerprintStore(local, () => 1_000_000);
  first.learned('a', { size: 1, mtimeMs: 1, ctimeMs: 3.5, ino: 42, hash: hashOf(1) });
  first.learned('b', { size: 2, mtimeMs: 2, ctimeMs: 3.5, ino: 42, hash: hashOf(2) });
  first.learned('a', { size: 3, mtimeMs: 3, ctimeMs: 3.5, ino: 42, hash: hashOf(3) });
  local.append('hashes-new.jsonl', '["cut');
  const again = fingerprintStore(local, () => 1_000_000);
  expect(Object.keys(again.all())).toEqual(['b', 'a']);
  expect(again.get('a')).toEqual({ size: 3, mtimeMs: 3, ctimeMs: 3.5, ino: 42, hash: hashOf(3) });
});

it('starts a line learned after a torn pending line apart from it', () => {
  const local = memoryLocal();
  local.append('hashes-new.jsonl', '["cut');
  const store = fingerprintStore(local, () => 1_000_000);
  store.learned('z', { size: 1, mtimeMs: 1, ctimeMs: 3.5, ino: 42, hash: hashOf(1) });
  expect(Object.keys(fingerprintStore(local, () => 1_000_000).all())).toEqual(['z']);
});

it('writes a path with either separator, or none, as its folder and name and reads it back', () => {
  const entry = { size: 1, mtimeMs: 2, ctimeMs: 3.5, ino: 42, hash: hashOf(1) };
  const all = { 'C:\\a\\b.pdf': entry, '/mnt/x/c.pdf': entry, 'bare.pdf': entry };
  const { text } = packFingerprints(all, 1_000_000);
  expect(JSON.parse(text).dirs).toEqual(['bare'.slice(0, 0), '/mnt/x/', 'C:\\a\\']);
  expect(unpackFingerprints(text)).toEqual(all);
});

it('counts the folder table in the size it holds to, to the byte', () => {
  const all = entries(300);
  const { text } = packFingerprints(all, 1_000_000);
  const cap = Math.floor(Buffer.byteLength(text) * 0.6);
  const packed = packFingerprints(all, cap);
  expect(Buffer.byteLength(packed.text)).toBeLessThanOrEqual(cap);
  expect(Buffer.byteLength(packed.text) + 120).toBeGreaterThan(cap);
});

it('starts with no fingerprints when a cache file cannot be read, and carries on', () => {
  const local = { ...memoryLocal(), read: () => { throw new Error('EACCES'); } };
  const store = fingerprintStore(local, () => 1_000_000);
  expect(store.all()).toEqual({});
  expect(() => store.learned('a', { size: 1, mtimeMs: 1, ctimeMs: 3.5, ino: 42, hash: hashOf(1) })).not.toThrow();
});

it('persists change time and inode for 2,000 files and discards the earlier tuple format', () => {
  const all = Object.fromEntries(Object.entries(entries(2_000)).map(([file, entry], index) =>
    [file, { ...entry, ctimeMs: index + 0.25, ino: index + 10 }]));
  expect(unpackFingerprints(packFingerprints(all, 1_000_000).text)).toEqual(all);
  expect(readFingerprintLine(JSON.stringify(["old.pdf", 1, 2, "A".repeat(43)]))).toBeNull();
});

it('keeps a hash learned after an append tears in the same run', () => {
  const local = memoryLocal();
  const append = local.append;
  local.append = (name, text) => {
    local.append = append;
    append(name, text.slice(0, 5));
    throw new Error('ENOSPC');
  };
  const store = fingerprintStore(local, () => 1_000_000);
  const entry = { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1, hash: hashOf(1) };
  store.learned('first', entry);
  store.learned('second', entry);
  expect(fingerprintStore(local, () => 1_000_000).all()).toEqual({ second: entry });
});
