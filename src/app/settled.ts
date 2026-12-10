import { settled, type Result } from '../domain/result';
import type { Repository } from '../ports';
import type { RecordKind } from '../domain/model';

export { settled };

/** A deal's record lists, as the load needs them; a list that rejects is a failed one (#1632). */
export const listDealRecords = (repo: Repository, dealId: string) => {
  const list = (kind: RecordKind) => settled(() => repo.list(kind, dealId));
  return Promise.all([list('question'), list('finding'), list('tombstone'), list('item'), list('familyLink')]);
};

/** Keep the first reported error in the same order as the deal's record lists. */
export function firstDealReadFailure(results: Result<unknown>[]) {
  for (const result of results) if (!result.ok) return result.error;
}
