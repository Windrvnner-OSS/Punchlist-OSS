import { expectOk } from '../expectOk';
import { Mem } from '../adapters/memRepo';
import { expect, test, vi } from 'vitest';
import { Journal } from '../../src/backend/operationJournal';
import { noteAppendedOperation } from '../../src/backend/logRepositoryReceipts';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';

test.each(['EIO', 'ENOSPC'])('a failed confirmed receipt is noted and recovered (%s)', async (code) => {
  const diagnostic = code === 'ENOSPC'
    ? 'receipt device ran out of blocks during append'
    : 'journal append rejected';
  let refuse = false;
  const folder = new Mem();
  const append = folder.append.bind(folder);
  folder.append = (file, text) => {
    if (refuse) throw Object.assign(new Error(diagnostic), { code });
    append(file, text);
  };
  const clock = () => new Date(0).toISOString();
  const journal = new Journal(folder, clock);
  const pending = { kind: 'op' as const, id: 'op', expectedRev: null, data: { state: 'pending' } };
  resultValue(await journal.transaction({ writes: [pending] }));
  refuse = true;
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    const confirmed = { ...pending, expectedRev: 1, data: { state: 'succeeded' } };
    await noteAppendedOperation(journal, { writes: [confirmed] }, confirmed.id, {}, undefined);
    const headline = code === 'ENOSPC' ? 'The disk is full' : 'The undo journal could not be written';
    if (code === 'ENOSPC') {
      expect(notes).toHaveBeenNthCalledWith(1, { what: 'writing the journal', text: diagnostic });
    }
    expect(notes).toHaveBeenLastCalledWith({
      what: 'saving a confirmed operation',
      text: `${headline}: ${diagnostic}`,
    });
    expect(notes).toHaveBeenCalledTimes(code === 'ENOSPC' ? 2 : 1);
    expect(resultValue(await journal.get(confirmed.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
    refuse = false;
    resultValue(await journal.transaction({ writes: [] }));
    const reopened = new Journal(folder, clock);
    expect(resultValue(await reopened.get(confirmed.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
  } finally {
    installErrorNotes(undefined);
  }
});

test.each(['ENOSPC', 'EIO'])('a damaged snapshot refusal keeps its diagnostic (%s)', async (code) => {
  const original = '{"dil/1/op/broken":';
  const diagnostic = 'could not reserve the damaged snapshot file';
  let refuse = true;
  const folder = new Mem();
  folder.write('ops.json', original);
  const write = folder.writeJournalBytes.bind(folder);
  folder.writeJournalBytes = (file, bytes) => {
    if (refuse) throw Object.assign(new Error(diagnostic), { code });
    write(file, bytes);
  };
  const journal = new Journal(folder, () => new Date(0).toISOString());
  expect(await journal.transaction({ writes: [] })).toMatchObject({
    ok: false,
    error: { kind: code === 'ENOSPC' ? 'storageFull' : 'failed', cause: diagnostic },
  });
  expect(folder.list()).toEqual(['ops.json']);
  refuse = false;
  expectOk(await journal.transaction({ writes: [] }));
  expect([...folder.files.values()]).toContain(original);
});
