import { expect, test, vi } from 'vitest';
import { Journal } from '../../src/backend/operationJournal';
import { noteAppendedOperation } from '../../src/backend/logRepositoryReceipts';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';

test('a failed confirmed receipt write is noted and the journal still recovers it', async () => {
  let text: string | null = null;
  let refuse = false;
  const journal = new Journal({
    read: () => text,
    write: (_file, next) => {
      if (refuse) throw Object.assign(new Error('journal replacement rejected'), { code: 'EIO' });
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
      text: 'journal replacement rejected',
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
