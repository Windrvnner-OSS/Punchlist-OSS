import { resultError } from '../domain/result';
import type { Operation } from '../domain/model';
import type { Transaction, Write } from '../ports';
import { noted } from '../ports/errorNotes';
import type { Journal } from './operationJournal';

/** Use the confirmed change line if the journal cannot take its receipt yet (#565). */
export async function noteAppendedOperation(
  journal: Journal, tx: Transaction, id: string | undefined, revs: Record<string, number>,
  complete: Transaction['completeReceipt'],
) {
  const saved = await saveAppendedReceipt(journal, tx, id, revs, complete).catch((error) => {
    noted(error, 'saving a confirmed operation');
    return null;
  });
  if (saved?.ok) {
    Object.assign(revs, saved.value);
    return;
  }
  if (saved) noted(resultError(saved.error), 'saving a confirmed operation');
  // The Store will try the journal again with its complete result and Undo data.
  if (id) journal.landed([id], false);
}

async function saveAppendedReceipt(
  journal: Journal, tx: Transaction, id: string | undefined, revs: Record<string, number>,
  complete: Transaction['completeReceipt'],
) {
  const writes = tx.writes.map((write) => {
    if (write.id === id && complete) return { ...write, data: complete(revs) };
    return withImportResultRevisions(write, id, revs);
  });
  return journal.transaction({ ...tx, writes });
}

/** The commit assigns revisions before the caller can receive its receipt. */
function withImportResultRevisions(
  write: Write, operationId: string | undefined, revs: Record<string, number>,
): Write {
  if (write.id !== operationId) return write;
  const operation = write.data as Operation | null;
  if (operation?.command !== 'ImportQuestions' || !operation.results) return write;
  const results = Object.fromEntries(Object.entries(operation.results).map(([key, result]) => {
    const id = key.slice(key.indexOf('/') + 1);
    return [key, result && typeof revs[id] === 'number' ? { ...result, rev: revs[id] } : result];
  }));
  const affected = operation.affected?.map((entry) => {
    const rev = revs[entry.id];
    return entry.removed || typeof rev !== 'number' ? entry : { ...entry, rev };
  });
  return { ...write, data: { ...operation, results, ...(affected ? { affected } : {}) } };
}
