import { settled, type Result } from '../domain/result';
import type { Repository } from '../ports';
import type { RecordKind } from '../domain/model';

export { settled };

/** A deal's record lists, as the load needs them; a list that rejects is a failed one (#1632). */
export const listDealRecords = (repo: Repository, dealId: string) => {
  const list = (kind: RecordKind) => settled(() => repo.list(kind, dealId));
  return Promise.all([list('question'), list('finding'), list('tombstone'), list('item'), list('familyLink')]);
};

/** Ask for something once at a time and give its value, or nothing when it failed: a failure is not kept (#1632). */
export async function askOnce<T>(asked: Set<string>, key: string, read: () => Promise<Result<T>>) {
  asked.add(key);
  try {
    const result = await settled(read);
    return result.ok ? result.value : undefined;
  } finally {
    asked.delete(key);
  }
}
