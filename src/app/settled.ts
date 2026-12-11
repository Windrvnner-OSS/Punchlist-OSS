import { settled, type Result } from '../domain/result';
import type { Repository } from '../ports';
import type { RecordKind } from '../domain/model';
import { noted } from '../ports/errorNotes';

export { settled };

/** A deal's record lists, as the load needs them; a list that rejects is a failed one (#1632). */
export const listDealRecords = (repo: Repository, dealId: string) => {
  const list = async (kind: RecordKind) => {
    const result = await settled(() => repo.list(kind, dealId));
    if (!result.ok) noted(result.error, `loading ${kind} records for a deal`);
    return result;
  };
  return Promise.all([list('question'), list('finding'), list('tombstone'), list('item'), list('familyLink')]);
};

/** Keep the first reported error in the same order as the deal's record lists. */
export function firstDealReadFailure(results: Result<unknown>[]) {
  for (const result of results) if (!result.ok) return result.error;
}
