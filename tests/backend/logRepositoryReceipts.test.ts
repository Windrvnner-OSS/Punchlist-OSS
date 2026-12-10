import { expect, test, vi } from 'vitest';
import { Journal } from '../../src/backend/operationJournal';
import { noteAppendedOperation } from '../../src/backend/logRepositoryReceipts';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';

test.each(['EIO', 'ENOSPC'])('a failed confirmed receipt is noted and recovered (%s)', async (code) => {
  const diagnostic = code === 'ENOSPC'
    ? 'receipt device ran out of blocks during replacement'
    : 'journal replacement rejected';
  let text: string | null = null;
  let refuse = false;
  const journal = new Journal({
    read: () => text,
    write: (_file, next) => {
      if (refuse) {
        throw Object.assign(new Error(diagnostic), { code });
      }
      text = next;
    },
  }, () => new Date(0).toISOString());
  const pending = { kind: 'op' as const, id: 'op', expectedRev: null, data: { state: 'pending' } };
  resultValue(await journal.transaction({ writes: [pending] }));
  refuse = true;
  const notes = vi.fn();
  installErrorNotes(notes);
  try {
    const confirmed = { ...pending, expectedRev: 1, data: { state: 'succeeded' } };
    await noteAppendedOperation(journal, { writes: [confirmed] }, confirmed.id, {}, undefined);
    expect(notes).toHaveBeenCalledExactlyOnceWith({
      what: 'saving a confirmed operation',
      text: code === 'ENOSPC' ? `The disk is full: ${diagnostic}` : diagnostic,
    });
    expect(resultValue(await journal.get(confirmed.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
    refuse = false;
    resultValue(await journal.transaction({ writes: [] }));
    const reopened = new Journal({ read: () => text, write: () => {} }, () => new Date(0).toISOString());
    expect(resultValue(await reopened.get(confirmed.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
  } finally {
    installErrorNotes(undefined);
  }
});

test.each(['ENOSPC', 'EIO'])('a damaged snapshot refusal keeps its diagnostic (%s)', async (code) => {
  const original = '{"dil/1/op/broken":';
  const diagnostic = 'could not reserve the damaged snapshot file';
  let refuse = true;
  const writes = new Map<string, string>();
  const journal = new Journal({
    read: (file) => writes.get(file) ?? (file === 'ops.json' ? original : null),
    write: (file, text) => {
      if (refuse) throw Object.assign(new Error(diagnostic), { code });
      writes.set(file, text);
    },
  }, () => new Date(0).toISOString());
  expect(await journal.transaction({ writes: [] })).toMatchObject({
    ok: false,
    error: { kind: code === 'ENOSPC' ? 'storageFull' : 'failed', cause: diagnostic },
  });
  expect(writes.size).toBe(0);
  refuse = false;
  expect((await journal.transaction({ writes: [] })).ok).toBe(true);
  expect([...writes.values()]).toContain(original);
});
