// @vitest-environment node
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  fingerprintLine, packFingerprints, readFingerprintLine, unpackFingerprints, type Fingerprints,
} from '../../src/backend/fingerprintFile';

const hashOf = (n: number) => createHash('sha256').update(`file-${n}`).digest('hex');
function entries(count: number): Fingerprints {
  const all: Fingerprints = {};
  for (let n = 0; n < count; n++) {
    const abs = `C:\\Deals\\Example\\Data Room\\${n % 40}\\Document ${n}.pdf`;
    all[abs] = { size: 10_000 + n, mtimeMs: 1_733_500_000_000.5 + n, hash: hashOf(n) };
  }
  return all;
}

it('round-trips every entry exactly, with the hash written shorter than hex', () => {
  const all = entries(50);
  const { text } = packFingerprints(all, 1_000_000);
  expect(unpackFingerprints(text)).toEqual(all);
  const first = Object.keys(all)[0] as string;
  expect(JSON.parse(text)[first]).toHaveLength(3);
  expect(JSON.parse(text)[first][2]).toHaveLength(43);
});

it('writes a learned line as a list and reads it back', () => {
  const entry = { size: 7, mtimeMs: 12.5, hash: hashOf(1) };
  expect(readFingerprintLine(fingerprintLine('C:\\a.pdf', entry))).toEqual(['C:\\a.pdf', entry]);
  expect(readFingerprintLine('{"cut":')).toBeNull();
});

it('drops the oldest-learned entries of 400,000 to fit a cap, keeping the newest in order', () => {
  const all = entries(400_000);
  const cap = 40_000_000;
  const { text, kept } = packFingerprints(all, cap);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(cap);
  const keys = Object.keys(all);
  const keptKeys = Object.keys(kept);
  expect(keptKeys.length).toBeGreaterThan(200_000);
  expect(keptKeys.length).toBeLessThan(400_000);
  expect(keptKeys).toEqual(keys.slice(keys.length - keptKeys.length));
  expect(unpackFingerprints(text)).toEqual(kept);
});

it('leaves everything alone when it is under the cap', () => {
  const all = entries(1_000);
  expect(packFingerprints(all, 100_000_000).kept).toBe(all);
});

it('keeps the newest entry even when one entry is bigger than the cap', () => {
  const all = entries(5);
  const { kept } = packFingerprints(all, 10);
  expect(Object.keys(kept)).toEqual([Object.keys(all).at(-1)]);
});

it('reads a damaged file as nothing, to be worked out again', () => {
  expect(unpackFingerprints('{"cut":')).toEqual({});
  expect(unpackFingerprints('{"a":[1,2]}')).toEqual({});
});
