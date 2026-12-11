import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { JournalFile } from '../../src/backend/journalFile';
import { encodeJournalFrame } from '../../src/backend/journalFrames';

import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const directories: string[] = [];
const clock = () => '2026-01-01T00:00:00Z';
const put = (id: string, rev = 1) => ({
  put: { id, env: { kind: 'op', schema: 1, rev, updatedAt: clock(), data: id } },
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  directories.push(dir);
  const folder = nodeFolder(dir, []);
  return { dir, folder, file: path.join(dir, 'ops.json'), journal: new JournalFile(folder, 'ops.json', clock) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unchanged and grown canonical generations read only required bytes', () => {
  const { folder, journal, file } = fixture();
  journal.commit([put('one')]);
  const read = vi.spyOn(fs, 'readSync');
  journal.refresh();
  expect(read).not.toHaveBeenCalled();
  const next = encodeJournalFrame([put('two')]);
  folder.append('ops.json', next);
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([Buffer.byteLength(next)]);
  expect(journal.get('two')).toEqual(put('two').put.env);
  read.mockClear();
  const firstReplacement = encodeJournalFrame([put('new')]);
  const replacement = Buffer.from(firstReplacement + encodeJournalFrame([put('end')]));
  expect(replacement.length).toBe(fs.statSync(file).size);
  folder.writeJournalBytes('ops.json', replacement);
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([replacement.length]);
  expect(journal.get('one')).toBeUndefined();
  fs.utimesSync(file, 1, 1);
  read.mockClear();
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([replacement.length]);
  read.mockClear();
  const smaller = Buffer.byteLength(firstReplacement);
  fs.truncateSync(file, smaller);
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([smaller]);
  expect(journal.get('end')).toBeUndefined();
});

test('visible bytes after failed fsync are reconciled only after a successful sync', () => {
  const { journal, file } = fixture();
  journal.commit([put('one')]);
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
    throw new Error('sync refused');
  });
  expect(() => journal.commit([put('two')])).toThrow('sync refused');
  const visible = fs.readFileSync(file);
  expect(() => journal.commit([put('two')])).toThrow('sync refused');
  sync.mockRestore();
  journal.commit([put('two')]);
  expect(fs.readFileSync(file)).toEqual(visible);
  expect(journal.get('two')).toEqual(put('two').put.env);
});

test('a restart archives a torn append and keeps the canonical prefix writable', () => {
  const { folder, journal, file } = fixture();
  journal.commit([put('one')]);
  const prefix = fs.readFileSync(file);
  folder.append('ops.json', encodeJournalFrame([put('two')]).slice(0, -5));
  const original = fs.readFileSync(file);
  const restart = new JournalFile(folder, 'ops.json', clock);
  restart.refresh();
  expect(restart.get('two')).toBeUndefined();
  expect(fs.readFileSync(file)).toEqual(prefix);
  expect(fs.readFileSync(path.join(path.dirname(file), 'ops.damaged-2026-01-01T00-00-00Z.json'))).toEqual(original);
  restart.commit([put('three')]);
  const final = new JournalFile(folder, 'ops.json', clock);
  const sync = vi.spyOn(fs, 'fsyncSync');
  final.refresh();
  expect([...final.entries()].map(([id]) => id)).toEqual(['one', 'three']);
  expect(sync).not.toHaveBeenCalled();
});

test('a short read invalidates the cursor and the next read replays the entire generation', () => {
  const { folder, journal, file } = fixture();
  journal.commit([put('one')]);
  folder.append('ops.json', encodeJournalFrame([put('two')]));
  const read = vi.spyOn(fs, 'readSync').mockReturnValueOnce(0);
  expect(() => journal.refresh()).toThrow('changed during its read');
  expect(journal.get('one')).toEqual(put('one').put.env);
  expect(journal.get('two')).toBeUndefined();
  read.mockClear();
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([fs.statSync(file).size]);
  expect(journal.get('two')).toEqual(put('two').put.env);
  folder.writeJournalBytes('ops.json', Buffer.from(encodeJournalFrame([put('new')])));
  journal.refresh();
  expect(journal.get('one')).toBeUndefined();
});

test('an unreliable inode never enables an unchanged shortcut', () => {
  const { folder, journal } = fixture();
  journal.commit([put('one')]);
  const realStat = fs.fstatSync;
  vi.spyOn(fs, 'fstatSync').mockImplementation((...args) => {
    const stat = Reflect.apply(realStat, fs, args);
    if (typeof stat.ino === 'bigint') {
      stat.ino = 0n;
    }
    return stat;
  });
  const read = vi.spyOn(fs, 'readSync');
  const frame = encodeJournalFrame([put('two')]);
  folder.append('ops.json', frame);
  journal.refresh();
  journal.refresh();
  const full = Buffer.byteLength(encodeJournalFrame([put('one')]) + frame);
  expect(read.mock.results.map(({ value }) => value)).toEqual([full, full]);
});

test('a short write followed by no progress is never acknowledged', () => {
  const { file, journal } = fixture();
  journal.commit([put('one')]);
  const original = fs.readFileSync(file);
  const write = fs.writeSync;
  const faults = vi.spyOn(fs, 'writeSync');
  faults.mockImplementationOnce((...args: unknown[]) => {
    const [fd, bytes] = args;
    if (typeof fd !== 'number' || !Buffer.isBuffer(bytes)) {
      throw new Error('Expected the journal append buffer');
    }
    return write(fd, bytes, 0, 80);
  }).mockReturnValueOnce(0);
  expect(() => journal.commit([put('two')])).toThrow('ENOSPC');
  expect(fs.readFileSync(file)).toEqual(original);
  expect(journal.get('two')).toBeUndefined();
  faults.mockRestore();
  journal.commit([put('three')]);
  expect(journal.get('three')).toEqual(put('three').put.env);
});

test('a failed checkpoint does not undo its synced append or redirect the next append', () => {
  const { folder, journal, file } = fixture();
  journal.commit([put('one')]);
  const stage = vi.spyOn(folder, 'writeJournalBytes').mockImplementationOnce(() => {
    throw new Error('Could not place checkpoint');
  });
  journal.commit([put('one', 2)]);
  expect(journal.get('one')).toEqual(put('one', 2).put.env);
  const read = vi.spyOn(fs, 'readSync');
  const length = fs.statSync(file).size;
  journal.refresh();
  expect(read.mock.results.map(({ value }) => value)).toEqual([length]);
  expect(stage).toHaveBeenCalledTimes(1);
  journal.commit([put('new')]);
  const next = new JournalFile(folder, 'ops.json', clock);
  next.refresh();
  expect([...next.entries()]).toEqual([['one', put('one', 2).put.env], ['new', put('new').put.env]]);
});

test('a complete failed append on an unreliable inode still requires reconciliation sync', () => {
  const { file, journal } = fixture();
  const realStat = fs.fstatSync;
  vi.spyOn(fs, 'fstatSync').mockImplementation((...args) => {
    const stat = Reflect.apply(realStat, fs, args);
    if (typeof stat.ino === 'bigint') {
      stat.ino = 0n;
    }
    return stat;
  });
  journal.commit([put('one')]);
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
    throw new Error('sync refused');
  });
  expect(() => journal.commit([put('two')])).toThrow('sync refused');
  expect(() => journal.refresh()).toThrow('sync refused');
  expect(journal.get('two')).toBeUndefined();
  const original = fs.readFileSync(file);
  sync.mockRestore();
  journal.commit([put('two')]);
  expect(fs.readFileSync(file)).toEqual(original);
  expect(journal.get('two')).toEqual(put('two').put.env);
});
