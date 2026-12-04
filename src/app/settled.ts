import { settled, type Result } from '../domain/result';
import type { Repository } from '../ports';
import type { RecordKind } from '../domain/model';

export { settled };

/** A deal's record lists, as the load needs them; a list that rejects is a failed one (#1632). */
export const listDealRecords = (repo: Repository, dealId: string) => {
  const list = (kind: RecordKind) => settled(() => repo.list(kind, dealId));
  return Promise.all([list('question'), list('finding'), list('tombstone'), list('item'), list('familyLink')]);
};
