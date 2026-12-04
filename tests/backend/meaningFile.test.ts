import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openMeaningFile } from '../../src/backend/meaningFile';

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
  await original.put('first', row);
  await original.close();
  fs.appendFileSync(file, tail);
  const recovered = await openMeaningFile(file, 2);
  expect(recovered.has('torn')).toBe(false);
  await recovered.put('next', row);
  await recovered.close();
  const reopened = await openMeaningFile(file, 2);
  expect([...((await reopened.load()).spans.keys())]).toEqual(['first', 'next']);
  await reopened.close();
});

it('retries a failed flush without publishing its frame', async () => {
  const storage = await openMeaningFile(file, 2);
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
    throw new Error('Flush failed');
  });
  await expect(storage.put('retry', row)).rejects.toThrow('Flush failed');
  expect(storage.has('retry')).toBe(false);
  flush.mockRestore();
  await storage.put('retry', row);
  expect((await storage.load()).vectors).toEqual(row);
  await storage.close();
});

it('loads latest rows into one buffer and distinguishes empty from missing', async () => {
  const storage = await openMeaningFile(file, 2);
  await storage.put('first', Float32Array.of(-1, 0));
  await storage.put('empty', empty);
  await storage.put('last', Float32Array.of(0, 1));
  await storage.put('first', row);
  await storage.close();
  const reopened = await openMeaningFile(file, 2);
  expect(reopened.has('empty')).toBe(true);
  expect(reopened.has('missing')).toBe(false);
  const { vectors, spans } = await reopened.load();
  expect(vectors.length).toBe(4);
  const first = spans.get('first');
  expect(first).toBeDefined();
  expect(vectors.subarray(first?.start, (first?.start ?? 0) + 2)).toEqual(row);
  expect(spans.get('empty')?.count).toBe(0);
  await reopened.close();
});

it('compacts live latest frames and retries a busy replacement', async () => {
  const storage = await openMeaningFile(file, 2);
  await storage.put('stale', row);
  await storage.put('live', row);
  await storage.put('live', empty);
  await storage.close();
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
  });
  const compacted = await openMeaningFile(file, 2, new Set(['live']));
  expect(rename).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(file, 'utf8')).toBe('{"id":"live","count":0}\n');
  expect(compacted.has('stale')).toBe(false);
  await compacted.close();
});

it('keeps the original file readable after a failed compaction', async () => {
  const storage = await openMeaningFile(file, 2);
  await storage.put('stale', row);
  await storage.put('live', row);
  await storage.close();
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
  await reopened.close();
});
