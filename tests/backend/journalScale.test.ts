import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { JournalFile } from '../../src/backend/journalFile';
import { encodeJournalFrame, type JournalMutation, scanJournalFrames } from '../../src/backend/journalFrames';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { processTimeout } from '../deadlines';

const directories: string[] = [];
const clock = () => '2026-01-01T00:00:00Z';
const name = 'ops.json';
const put = (id: string, rev: number, text: string, undoneBy?: string) => ({
  put: { id, env: { schema: 1, kind: 'op', rev, updatedAt: clock(), data: { text, undoneBy } } },
});
const width = (mutation: ReturnType<typeof put>) => Buffer.byteLength(encodeJournalFrame([mutation]));

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-scale-'));
  directories.push(directory);
  const folder = nodeFolder(directory, []);
  const staged = vi.spyOn(folder, 'writeJournalBytes');
  const appended = vi.spyOn(folder, 'append');
  const open = () => new JournalFile(folder, name, clock);
  return { folder, staged, appended, open, file: path.join(directory, name) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('obsolete bytes fund exact compaction at equality', () => {
  const { folder, open, staged, file } = fixture();
  const journal = open();
  const original = put('original', 1, '雪', 'absent');
  const next = put('original', 2, '雪', 'absent');
  expect(width(original)).toBe(width(next));
  journal.commit([original]);
  expect(staged).toHaveBeenCalledTimes(1);
  journal.commit([next]);
  expect(staged).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(file, 'utf8')).toBe(encodeJournalFrame([next]));
  expect([...openAndRefresh(open).entries()]).toEqual([['original', next.put.env]]);
  expect(folder.list()).toEqual([name]);
});

function openAndRefresh(open: () => JournalFile) {
  const journal = open();
  journal.refresh();
  return journal;
}

function fixedStride(count: number): number {
  const { open, staged, appended, file } = fixture();
  const journal = open();
  const pending = (id: string) => put(id, 1, 'pending');
  const settled = (id: string) => put(id, 2, 'succeeded 雪');
  const initial = width(pending('0000'));
  const complete = width(settled('0000'));
  expect(initial).toBeLessThan(complete);
  const read = vi.spyOn(fs, 'readSync');
  const records = journal.entries() as Map<string, unknown>;
  const scans = [
    vi.spyOn(records, Symbol.iterator), vi.spyOn(records, 'entries'), vi.spyOn(records, 'keys'),
    vi.spyOn(records, 'values'), vi.spyOn(records, 'forEach'),
  ];
  for (let index = 0; index < count; index++) {
    const id = String(index).padStart(4, '0');
    journal.commit([pending(id)]);
    journal.commit([settled(id)]);
  }
  expect(staged.mock.calls.map(([, bytes]) => bytes.length)).toEqual([initial]);
  const traffic = appended.mock.calls.map(([, frame]) => Buffer.byteLength(frame));
  expect(traffic).toEqual([complete, ...Array.from({ length: count - 1 }, () => [initial, complete]).flat()]);
  expect(read.mock.results.map(({ value }) => value)).toEqual([initial, ...traffic]);
  for (const scan of scans) {
    expect(scan).not.toHaveBeenCalled();
  }
  read.mockClear();
  journal.refresh();
  expect(read).not.toHaveBeenCalled();
  const restarted = openAndRefresh(open);
  expect([...restarted.entries()]).toEqual(Array.from({ length: count }, (_, index) => {
    const id = String(index).padStart(4, '0');
    return [id, settled(id).put.env];
  }));
  const size = count * (initial + complete);
  expect(read.mock.results.map(({ value }) => value)).toEqual([size]);
  expect(fs.statSync(file).size).toBe(size);
  read.mockRestore();
  return size;
}

// Keep one durable commit per mutation to check every suffix read and catch any full-map iteration.
// Windows CI took 74 s for the 12,288 flushes.
test('fixed-stride I/O grows linearly', () => {
  expect(fixedStride(4096)).toBe(2 * fixedStride(2048));
}, processTimeout * 4);

test('varied retained receipts and links survive replacement and restart at deal scale', () => {
  const { open, appended, staged, file } = fixture();
  let journal = open();
  const records = new Map();
  const batch: JournalMutation[] = [];
  const batchSize = 16;
  for (let index = 0; index < 2048; index++) {
    const id = String(index % 128);
    const state = put(id, index + 1, '契約'.repeat((index % 19) + 1), index % 5 ? undefined : 'absent');
    batch.push(state);
    records.set(id, state.put.env);
    if (index % 7 === 0) {
      const deleted = String((index + 40) % 128);
      batch.push({ delete: deleted });
      records.delete(deleted);
    }
    // Compaction funding and replay depend on mutation order, not on a sync between each mutation.
    if ((index + 1) % batchSize === 0) {
      journal.commit(batch);
      batch.length = 0;
    }
    if (index === 1023) {
      journal = openAndRefresh(open);
    }
  }
  expect([...openAndRefresh(open).entries()]).toEqual([...records]);
  expect(appended).toHaveBeenCalledTimes(2048 / batchSize - 1);
  const [placement, ...rewrites] = staged.mock.calls.map(([, bytes]) => bytes.length);
  expect(rewrites.length).toBeGreaterThan(1);
  const appends = appended.mock.calls.reduce((total, [, text]) => total + Buffer.byteLength(text), 0);
  expect(rewrites.reduce((total, bytes) => total + bytes, 0)).toBeLessThanOrEqual(placement + appends);
  expect(scanJournalFrames(fs.readFileSync(file)).damage).toEqual([]);
}, processTimeout * 4);
