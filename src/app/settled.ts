import { fail, type Result } from '../domain/result';
import type { Repository } from '../ports';
import type { RecordKind } from '../domain/model';

/**
 * A service call that rejects instead of returning a failure is a failed result, so the caller's own failed path
 * clears the in-progress mark it set before the call (#1632).
 */
export async function settled<T>(call: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call();
  } catch (error) {
    return fail({ kind: 'failed', message: errorText(error) });
  }
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A thrown error as a failed result that says what was being done, then the error's own text (#1643). */
export const failedWith = (what: string, error: unknown) =>
  fail({ kind: 'failed', message: `${what}: ${errorText(error)}` });

/** A deal's four record lists, as the load needs them; a list that rejects is a failed one (#1632). */
export const listDealRecords = (repo: Repository, dealId: string) => {
  const list = (kind: RecordKind) => settled(() => repo.list(kind, dealId));
  return Promise.all([list('question'), list('finding'), list('tombstone'), list('item')]);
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
