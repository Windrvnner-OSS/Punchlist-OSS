import type { StaleValues } from '../domain/result';

/** The refusal used when a field no longer holds the value its text was typed over. */
const CHANGED_ELSEWHERE = 'Changed elsewhere';

/** That refusal, with its cause on it, as the kind it is given where it is raised. */
export function changedElsewhere<K extends 'conflict' | 'rejected'>(
  kind: K, stale?: StaleValues, recordId = stale?.recordId,
) {
  return {
    kind, message: CHANGED_ELSEWHERE, reason: 'changedElsewhere' as const,
    ...(stale && { stale }), ...(recordId !== undefined && { recordId }),
  };
}
