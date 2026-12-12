import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encodeJournalFrame } from '../../src/backend/journalFrames';
import { Journal } from '../../src/backend/operationJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { resultValue } from '../../src/domain/result';
import type { Transaction } from '../../src/ports';

const stamp = '2026-01-01T00:00:00Z';
const name = 'ops.json';
const directories: string[] = [];
const write = (id: string, data: unknown, expectedRev: number | 'any' | null = null) =>
  ({ kind: 'op' as const, id, data, expectedRev });
const put = (id: string, rev: number, data: unknown) =>
  ({ put: { id, env: { kind: 'op', schema: 1, rev, updatedAt: stamp, data } } });
const succeeded = { state: 'succeeded' };

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-receipts-'));
  directories.push(dir);
  const folder = nodeFolder(dir, []);
  const open = () => new Journal(folder, () => stamp);
  return { dir, folder, open, journal: open(), file: path.join(dir, name) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  { action: 'create with expectedRev null', warm: true, tx: { writes: [write('mine', succeeded)] } },
  { action: 'write with expectedRev any', warm: true, tx: { writes: [write('mine', succeeded, 'any')] } },
  {
    action: 'delete with expectedRev 1', warm: true,
    tx: { writes: [], deletes: [{ kind: 'op', id: 'mine', expectedRev: 1 }] },
  },
  { action: 'create on the first read', warm: false, tx: { writes: [write('mine', succeeded)] } },
] satisfies { action: string; warm: boolean; tx: Pick<Transaction, 'writes' | 'deletes'> }[])(
  'a refused journal read cannot erase durable receipts during $action',
  async ({ warm, tx }) => {
    const { journal: a, open, file } = fixture();
    const b = open();
    const deletesMine = Boolean(tx.deletes?.length);
    const initial = [write('initial', succeeded)];
    if (deletesMine) initial.push(write('mine', succeeded));
    resultValue(await (warm ? a : b).transaction({ writes: initial }));
    if (warm) expect(resultValue(await a.get('initial'))?.rev).toBe(1);
    const newer = { ...succeeded, result: 'A durable reply from B' };
    resultValue(await b.transaction({ writes: [write('newer', newer)] }));
    const before = fs.readFileSync(file);

    let refusedReads = 0;
    const realOpen = fs.openSync;
    const busy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === file && flags === 'r') {
        refusedReads++;
        throw Object.assign(new Error('Journal read refused'), { code: 'EBUSY' });
      }
      return realOpen(target, flags, mode);
    });
    const result = await a.transaction(tx).finally(() => busy.mockRestore());
    expect(refusedReads).toBeGreaterThan(0);

    const restarted = open();
    expect(resultValue(await restarted.get('newer'))).toMatchObject({ rev: 1, envelope: { data: newer } });
    expect(resultValue(await restarted.get('initial'))).toMatchObject({ rev: 1, envelope: { data: succeeded } });
    const mine = resultValue(await restarted.get('mine'));
    const after = fs.readFileSync(file);
    if (result.ok) {
      expect(after.length).toBeGreaterThan(before.length);
      expect(after.subarray(0, before.length)).toEqual(before);
      expect(result.value).toEqual(deletesMine ? {} : { mine: 1 });
    } else {
      expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
      expect(after).toEqual(before);
    }
    if (result.ok !== deletesMine) {
      expect(mine).toMatchObject({ rev: 1, envelope: { data: succeeded } });
    } else {
      expect(mine).toBeNull();
    }
  },
);

test.each(['EditQuestionField', 'Undo'])('confirmation leaves a future %s receipt read-only', async (command) => {
  const { file, folder, journal, open } = fixture();
  const pending = { state: 'pending', command, input: { opId: 'original', originalRevision: 1 }, extra: 'kept' };
  const inverse = put('receipt', 1, pending);
  inverse.put.env.schema = 999;
  const bytes = encodeJournalFrame([put('original', 1, succeeded), inverse]);
  folder.append(name, bytes);

  journal.landed(['receipt']);
  const restarted = open();
  restarted.landed(['receipt']);
  expect.soft(resultValue(await restarted.get('receipt'))?.envelope).toEqual(inverse.put.env);
  expect.soft(resultValue(await restarted.get('original'))?.envelope).toEqual(put('original', 1, succeeded).put.env);
  expect(fs.readFileSync(file)).toEqual(Buffer.from(bytes));
});

async function oweUndo(journal: Journal) {
  const inverse = { state: 'pending', command: 'Undo', input: { opId: 'original', originalRevision: 1 } };
  resultValue(await journal.transaction({ writes: [write('original', succeeded), write('inverse', inverse)] }));
  journal.landed(['inverse'], false);
}

test('an eligible owed pair rejects overlap and settles with an unrelated write', async () => {
  const { journal, open } = fixture();
  await oweUndo(journal);
  expect(await journal.transaction({ writes: [write('original', succeeded, 'any')] })).toMatchObject({
    ok: false, error: { message: expect.stringContaining('settlement is pending') },
  });
  expect(resultValue(await open().get('inverse'))?.rev).toBe(1);
  expect(resultValue(await journal.transaction({ writes: [write('unrelated', succeeded)] }))).toEqual({ unrelated: 1 });
  const restarted = open();
  expect(resultValue(await restarted.get('original'))).toMatchObject({
    rev: 2, envelope: { data: { undoneBy: 'inverse' } },
  });
  expect(resultValue(await restarted.get('inverse'))).toMatchObject({
    rev: 2, envelope: { data: { state: 'succeeded' } },
  });
});

test.each(['changed base', 'one outcome'])('an owed Undo pair invalidates together on %s', async (changed) => {
  const { journal, open } = fixture();
  await oweUndo(journal);
  const data = changed === 'one outcome' ? { ...succeeded, undoneBy: 'inverse' } : { ...succeeded, changed: true };
  resultValue(await open().transaction({ writes: [write('original', data, 1)] }));
  journal.landed(['inverse']);
  expect(await journal.transaction({ writes: [write('inverse', succeeded, 1)] })).toMatchObject({
    ok: false, error: { kind: 'conflict', recordId: 'original', expected: 1, actual: 2 },
  });
  resultValue(await journal.transaction({ writes: [write('unrelated', succeeded)] }));
  const restarted = open();
  expect(resultValue(await restarted.get('original'))?.envelope.data).toEqual(data);
  expect(resultValue(await restarted.get('inverse'))?.rev).toBe(1);
});

test.each(['write', 'delete'])('a newer durable revision releases the invalidated pair for a %s', async (action) => {
  const { journal, open } = fixture();
  await oweUndo(journal);
  const peer = open();
  resultValue(await peer.transaction({ writes: [write('original', { ...succeeded, changed: true }, 1)] }));
  const writes = [write('inverse', succeeded, 1)];
  const deletes = [{ kind: 'op' as const, id: 'inverse', expectedRev: 1 }];
  const tx = action === 'write' ? { writes } : { writes: [], deletes };

  expect(await journal.transaction(tx)).toMatchObject({
    ok: false, error: { kind: 'conflict', recordId: 'original', expected: 1, actual: 2 },
  });
  resultValue(await peer.transaction({ writes: [write('original', succeeded, 2)] }));

  expect(await journal.transaction(tx)).toEqual({ ok: true, value: action === 'write' ? { inverse: 2 } : {} });
  expect(resultValue(await open().get('inverse'))?.rev ?? null).toBe(action === 'write' ? 2 : null);
});

test('a durably satisfied owed Undo pair is neither repeated nor treated as a conflict', async () => {
  const { journal, folder, open } = fixture();
  await oweUndo(journal);
  const records = resultValue(await journal.list());
  folder.append(name, encodeJournalFrame(records.map(({ id, envelope }) => ({ put: { id, env: envelope } }))));
  expect(resultValue(await journal.transaction({ writes: [write('inverse', succeeded, 2)] }))).toEqual({ inverse: 3 });
  expect(resultValue(await open().get('original'))?.rev).toBe(2);
});

test('explicit writes and deletes use the owed singleton revision', async () => {
  const { journal, open } = fixture();
  const pending = { state: 'pending' };
  resultValue(await journal.transaction({ writes: [write('edit', pending), write('delete', pending)] }));
  journal.landed(['edit', 'delete'], false);
  const deletes = [{ kind: 'op' as const, id: 'delete', expectedRev: 2 }];
  const edited = await journal.transaction({ writes: [write('edit', succeeded, 2)], deletes });
  expect(resultValue(edited)).toEqual({ edit: 3 });
  expect(resultValue(await open().get('delete'))).toBeNull();
  expect(resultValue(await open().get('edit'))?.rev).toBe(3);
});

test('damaged superseding mutations expose earlier receipts without applying half an Undo', async () => {
  const { dir, folder, file, journal, open } = fixture();
  const before = Buffer.from(encodeJournalFrame([put('original', 1, succeeded), put('deleted', 1, succeeded)]));
  const undo = Buffer.from(encodeJournalFrame([
    put('original', 2, { ...succeeded, undoneBy: 'inverse' }), put('inverse', 2, succeeded),
  ]));
  const deletion = Buffer.from(encodeJournalFrame([{ delete: 'deleted' }]));
  undo[75] = 0xff;
  deletion[75] = 0;
  const after = Buffer.from(encodeJournalFrame([put('intact', 1, succeeded)]));
  const damaged = Buffer.concat([before, undo, deletion, after]);
  folder.writeJournalBytes(name, damaged);
  const stage = folder.writeJournalBytes.bind(folder);
  const blocked = vi.spyOn(folder, 'writeJournalBytes').mockImplementation((target, bytes) => {
    if (target.includes('.damaged-')) {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    }
    stage(target, bytes);
  });
  expect(resultValue(await journal.list()).map(({ id, rev }) => [id, rev])).toEqual([
    ['original', 1], ['deleted', 1], ['intact', 1],
  ]);
  expect(await journal.transaction({ writes: [write('new', succeeded)] })).toMatchObject({
    ok: false, error: { kind: 'storageFull' },
  });
  expect(fs.readFileSync(file)).toEqual(damaged);
  blocked.mockRestore();
  const repaired = await journal.transaction({ writes: [write('original', succeeded, 1)] });
  expect(resultValue(repaired)).toEqual({ original: 2 });
  expect(resultValue(await open().get('intact'))?.rev).toBe(1);
  const archives = folder.list().filter((target) => target.includes('.damaged-'));
  expect(archives).toHaveLength(1);
  expect(fs.readFileSync(path.join(dir, archives[0]))).toEqual(damaged);
});

test('confirmation received while the journal is unread is applied only after a fresh read', async () => {
  const { folder, journal, open } = fixture();
  resultValue(await journal.transaction({ writes: [write('receipt', { state: 'pending' })] }));
  const read = vi.spyOn(folder, 'readJournalBytes').mockImplementation(() => {
    throw new Error('Journal read refused');
  });
  journal.landed(['receipt'], false);
  expect(resultValue(await journal.get('receipt'))?.rev).toBe(1);
  expect(resultValue(await journal.get('receipt'))?.envelope.data).toEqual({ state: 'pending' });
  read.mockRestore();
  expect(resultValue(await journal.get('receipt'))?.rev).toBe(2);
  expect(resultValue(await journal.get('receipt'))?.envelope.data).toMatchObject(succeeded);
  resultValue(await journal.transaction({ writes: [write('unrelated', succeeded)] }));
  expect(resultValue(await open().get('receipt'))?.rev).toBe(2);
});

test.each([1, 'any'] as const)('delayed sync returns the attempted revision on retry (%s)', async (rev) => {
  const { file, folder } = fixture();
  let time = 0;
  const journal = new Journal(folder, () => new Date(++time).toISOString());
  resultValue(await journal.transaction({ writes: [write('receipt', { state: 'pending' })] }));
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
    throw new Error('sync refused');
  });
  const writes = [write('receipt', { ...succeeded, result: 'A durable reply' }, rev)];
  expect(await journal.transaction({ writes })).toMatchObject({ ok: false });
  const visible = fs.readFileSync(file);
  sync.mockRestore();
  expect(resultValue(await journal.transaction({ writes }))).toEqual({ receipt: 2 });
  expect(fs.readFileSync(file)).toEqual(visible);
  expect(resultValue(await journal.get('receipt'))?.rev).toBe(2);
});
