import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type MeaningFile, openMeaningFile } from '../../src/backend/meaningFile';

function put(file: MeaningFile, id: string, vectors: Float32Array): void {
  const writer = file.begin(id);
  try {
    writer.append(vectors);
    writer.commit();
  } finally {
    writer.cancel();
  }
}

let dir: string;
let file: string;
const row = Float32Array.of(1, 0);
const empty = new Float32Array();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-file-'));
  file = path.join(dir, 'vectors.bin');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each(['{"id"', '{"id":"torn","count":2}\n1234'])('recovers a torn tail: %s', async (tail) => {
  const original = await openMeaningFile(file, 2);
  put(original, 'first', row);
  fs.appendFileSync(file, tail);
  const recovered = await openMeaningFile(file, 2);
  expect(recovered.has('torn')).toBe(false);
  put(recovered, 'next', row);
  const reopened = await openMeaningFile(file, 2);
  expect([...reopened.rows(new Set(['first', 'next', 'torn']))].map(({ docId }) => docId)).toEqual(['first', 'next']);
});

it('retries a failed flush without publishing its frame', async () => {
  const storage = await openMeaningFile(file, 2);
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
    throw new Error('Flush failed');
  });
  expect(() => put(storage, 'retry', row)).toThrow('Flush failed');
  expect(storage.has('retry')).toBe(false);
  flush.mockRestore();
  put(storage, 'retry', row);
  expect([...storage.rows(new Set(['retry']))]).toEqual([{ docId: 'retry', vectors: row }]);
});

it('loads latest rows and distinguishes empty from missing', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'first', Float32Array.of(-1, 0));
  put(storage, 'empty', empty);
  put(storage, 'last', Float32Array.of(0, 1));
  put(storage, 'first', row);
  const reopened = await openMeaningFile(file, 2);
  expect(reopened.has('empty')).toBe(true);
  expect(reopened.has('missing')).toBe(false);
  expect([...reopened.rows(new Set(['first', 'empty', 'last']))]).toEqual([
    { docId: 'first', vectors: row },
    { docId: 'last', vectors: Float32Array.of(0, 1) },
  ]);
  expect(reopened.rowCount('empty')).toBe(0);
});

it('compacts live latest frames and retries a busy replacement', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'stale', row);
  put(storage, 'live', row);
  put(storage, 'live', empty);
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
  });
  const compacted = await openMeaningFile(file, 2, new Set(['live']));
  expect(rename).toHaveBeenCalledTimes(2);
  expect(compacted.rowCount('live')).toBe(0);
  expect(compacted.has('stale')).toBe(false);
});

it('keeps the original file readable after a failed compaction', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'stale', row);
  put(storage, 'live', row);
  const original = fs.readFileSync(file);
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw new Error('Replacement failed');
  });
  await expect(openMeaningFile(file, 2, new Set(['live']))).rejects.toThrow('Replacement failed');
  rename.mockRestore();
  expect(fs.readFileSync(file)).toEqual(original);
  expect(fs.readdirSync(dir)).toEqual(['vectors.bin']);
  const reopened = await openMeaningFile(file, 2);
  expect(reopened.has('stale')).toBe(true);
});

it('keeps readable frames on both sides of a corrupt middle document', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'first', row);
  put(storage, 'middle', row);
  put(storage, 'last', row);
  const bytes = fs.readFileSync(file);
  const offset = bytes.indexOf('"middle"');
  expect(offset).toBeGreaterThan(0);
  bytes[offset] = 0;
  fs.writeFileSync(file, bytes);
  const recovered = await openMeaningFile(file, 2);
  const ids = new Set(['first', 'middle', 'last']);
  expect([...recovered.rows(ids)].map(({ docId }) => docId)).toEqual(['first', 'last']);
});

it('preserves the last committed version when a later write stops before the marker', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'first', row);
  const writer = storage.begin('first');
  writer.append(Float32Array.of(-1, 0));
  const recovered = await openMeaningFile(file, 2);
  expect([...recovered.rows(new Set(['first']))][0]?.vectors).toEqual(row);
  put(recovered, 'next', row);
  const reopened = await openMeaningFile(file, 2);
  expect([...reopened.rows(new Set(['first', 'next']))].map(({ docId }) => docId)).toEqual(['first', 'next']);
});

it('keeps already loaded vector rows when another document changes', async () => {
  const storage = await openMeaningFile(file, 2);
  put(storage, 'first', row);
  put(storage, 'next', row);
  const ids = new Set(['first', 'next']);
  const first = [...storage.rows(ids)][0].vectors;
  put(storage, 'next', Float32Array.of(0, 1));
  expect([...storage.rows(ids)].find(({ docId }) => docId === 'first')?.vectors).toBe(first);
  expect([...storage.rows(ids)].find(({ docId }) => docId === 'next')?.vectors).toEqual(Float32Array.of(0, 1));
});
