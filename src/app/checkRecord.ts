import type { CheckSummary } from '../ports';
import type { Result } from '../domain/result';
import type { State } from './state';

type CheckRecord = State['checks'][string];

/**
 * What a check of everything leaves in the deal's check record. An incomplete check keeps the last complete check's
 * date; what it could not reach, or that it did not finish, stays until a later check clears it (it is a record, not
 * a notice that fades). `ran` is when this check ended.
 */
export function checkRecordAfter(before: CheckRecord, result: Result<CheckSummary>, ran: string): CheckRecord {
  if (result.ok) {
    const unchecked = result.value.unchecked;
    const left = unchecked && (unchecked.items || unchecked.findings)
      ? { items: unchecked.items ?? 0, findings: unchecked.findings ?? 0, at: ran, changed: false }
      : null;
    const offerDeep = result.value.offerDeep ? result.value.sample : null;
    return { at: result.value.at ?? before.at, offerDeep, left, failedAt: null };
  }
  const stopped = result.error.kind === 'failed' || result.error.kind === 'unreachable';
  const failedAt = stopped ? ran : before.failedAt ?? null;
  return { at: before.at, offerDeep: before.offerDeep, left: before.left ?? null, failedAt };
}
