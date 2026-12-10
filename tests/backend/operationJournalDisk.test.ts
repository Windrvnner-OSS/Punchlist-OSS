import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test, TestRunner, vi } from 'vitest';
import { Journal } from '../../src/backend/operationJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { resultValue } from '../../src/domain/result';
import { dealQuestionRows } from '../fixtures/dealQuestionRows';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';

const at = () => '2026-12-01T00:00:00.000Z';

function journal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-journal-'));
  onTestFinished(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { file: path.join(dir, 'ops.json'), first: new Journal(nodeFolder(dir), at),
    second: new Journal(nodeFolder(dir), at) };
}

test('portfolio reads reuse unchanged receipts and see another writer’s replacement', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(60_000);
  const { file, first, second } = journal();
  const writes = dealQuestionRows(2000).map(({ number, text }) => ({
    kind: 'op' as const, id: `draft-${number}`, expectedRev: null,
    data: { text, state: 'pending' },
  }));
  expect(resultValue(await first.transaction({ writes }))).toHaveProperty('draft-2000', 1);
  const id = 'draft-2000';
  expect(resultValue(await second.get(id))?.rev).toBe(1);
  const reads = vi.spyOn(fs, 'readFileSync');
  const expectReceiptReads = () =>
    reads.mock.calls.filter(([name]) => name === file || typeof name === 'number').length;
  try {
    for (let count = 0; count < 120; count++) expect(resultValue(await second.get(id))?.rev).toBe(1);
    expect(expectReceiptReads()).toBe(0);
    const changed = { ...writes.at(-1)!, expectedRev: 1 };
    expect(resultValue(await first.transaction({ writes: [changed] }))).toEqual({ [id]: 2 });
    expect(resultValue(await second.get(id))?.rev).toBe(2);
    expect(expectReceiptReads()).toBe(2);
    const refused = await second.transaction({ writes: [changed] });
    expect(refused).toMatchObject({ ok: false, error: { kind: 'conflict', expected: 1, actual: 2 } });
  } finally {
    reads.mockRestore();
  }
}, processTimeout);

test('failed receipt replacement leaves the last successful disk snapshot available after restart', async () => {
  const { file, first, second } = journal();
  const write = { kind: 'op' as const, id: 'draft-37', data: { state: 'pending' } };
  const created = resultValue(await first.transaction({ writes: [{ ...write, expectedRev: null }] }));
  expect(created).toEqual({ [write.id]: 1 });
  expect(resultValue(await second.get(write.id))?.rev).toBe(1);
  const rename = fs.renameSync;
  const replace = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === file) throw Object.assign(new Error('Disk full when replacing receipt'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  try {
    const sent = { ...write, expectedRev: 1, data: { state: 'succeeded' } };
    expect(await first.transaction({ writes: [sent] })).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  } finally {
    replace.mockRestore();
  }
  expect(resultValue(await first.get(write.id))?.envelope.data).toEqual({ state: 'pending' });
  expect(resultValue(await second.get(write.id))?.envelope.data).toEqual({ state: 'pending' });
  const fresh = new Journal(nodeFolder(path.dirname(file)), at);
  expect(resultValue(await fresh.get(write.id))?.rev).toBe(1);
  fresh.landed([write.id]);
  expect(resultValue(await second.get(write.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
});

test('an unchanged snapshot does not let a writer ignore an open refusal', async () => {
  const { file, first } = journal();
  const readOnly = new Journal(nodeFolder(path.dirname(file), []), at);
  const write = { kind: 'op' as const, id: 'draft-41', data: { state: 'pending' } };
  resultValue(await first.transaction({ writes: [{ ...write, expectedRev: null }] }));
  expect(resultValue(await readOnly.get(write.id))?.rev).toBe(1);
  const open = fs.openSync;
  const lock = vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (name === file) throw Object.assign(new Error('Journal is locked'), { code: 'EBUSY' });
    return open(name, flags, mode);
  });
  try {
    const result = await readOnly.transaction({ writes: [{ ...write, expectedRev: 1 }] });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
  } finally {
    lock.mockRestore();
  }
  expect(resultValue(await first.get(write.id))?.rev).toBe(1);
  expect(resultValue(await readOnly.get(write.id))?.rev).toBe(1);
});

test('rewriting one receipt reuses unchanged serialized entries and keeps them on disk', async () => {
  const { first, second } = journal();
  const untouched = {
    kind: 'op' as const, id: 'draft-"37"', expectedRev: null,
    data: { state: 'pending', text: 'Échéance – 予定日' },
  };
  const changed = { kind: 'op' as const, id: 'draft-41', expectedRev: null, data: { state: 'pending' } };
  const removed = { kind: 'op' as const, id: 'draft-42', expectedRev: null, data: { state: 'pending' } };
  resultValue(await first.transaction({ writes: [untouched, changed, removed] }));
  const stringify = vi.spyOn(JSON, 'stringify');
  const diskWrites = vi.spyOn(fs, 'writeFileSync');
  try {
    const settled = { ...changed, expectedRev: 1, data: { state: 'succeeded' } };
    const deletes = [{ kind: 'op' as const, id: removed.id, expectedRev: 1 }];
    expect(resultValue(await first.transaction({ writes: [settled], deletes }))).toEqual({ [changed.id]: 2 });
    expect(diskWrites.mock.calls.some(([, data]) => Buffer.isBuffer(data))).toBe(true);
    expect(stringify.mock.calls.filter(([value]) => value === `dil/1/op/${untouched.id}`)).toEqual([]);
  } finally {
    stringify.mockRestore();
    diskWrites.mockRestore();
  }
  expect(resultValue(await second.get(untouched.id))?.envelope.data).toEqual(untouched.data);
  expect(resultValue(await second.get(changed.id))?.envelope.data).toEqual({ state: 'succeeded' });
  expect(resultValue(await first.get(removed.id))).toBeNull();
  expect(resultValue(await second.get(removed.id))).toBeNull();
});

test('successful receipt replacements flush before rename without removing the already moved path', async () => {
  const { file, first } = journal();
  const write = { kind: 'op' as const, id: 'draft-37', data: { state: 'pending' }, expectedRev: null };
  const removes = vi.spyOn(fs, 'rmSync');
  const flushes = vi.spyOn(fs, 'fsyncSync');
  const renames = vi.spyOn(fs, 'renameSync');
  try {
    expect(resultValue(await first.transaction({ writes: [write] }))).toEqual({ [write.id]: 1 });
    expect(flushes).toHaveBeenCalledOnce();
    expect(renames).toHaveBeenCalledOnce();
    expect(flushes.mock.invocationCallOrder[0]).toBeLessThan(renames.mock.invocationCallOrder[0]);
    expect(removes.mock.calls.filter(([name]) => String(name).startsWith(file + '.'))).toEqual([]);
  } finally {
    removes.mockRestore();
    flushes.mockRestore();
    renames.mockRestore();
  }
  const fresh = new Journal(nodeFolder(path.dirname(file)), at);
  expect(resultValue(await fresh.get(write.id))?.envelope.data).toEqual(write.data);
});

test('a refused staged flush leaves the old receipt and no published replacement after restart', async () => {
  const { file, first } = journal();
  const write = { kind: 'op' as const, id: 'draft-37', data: { state: 'pending' }, expectedRev: null };
  resultValue(await first.transaction({ writes: [write] }));
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Disk full when flushing receipt'), { code: 'ENOSPC' });
  });
  try {
    const done = { ...write, data: { state: 'succeeded' }, expectedRev: 1 };
    expect(await first.transaction({ writes: [done] })).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  } finally {
    flush.mockRestore();
  }
  expect(fs.readdirSync(path.dirname(file))).toEqual(['ops.json']);
  const fresh = new Journal(nodeFolder(path.dirname(file)), at);
  expect(resultValue(await fresh.get(write.id))).toMatchObject({ rev: 1, envelope: { data: write.data } });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
