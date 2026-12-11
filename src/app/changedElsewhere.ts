import type { Failure, StaleValues } from '../domain/result';

/** The refusal used when a field no longer holds the value its text was typed over. */
const CHANGED_ELSEWHERE = 'Changed elsewhere';

/** That refusal, with its cause on it, as the kind it is given where it is raised. */
export function changedElsewhere<K extends 'conflict' | 'rejected'>(
  kind: K, target?: string | StaleValues,
): Extract<Failure, { kind: K }> {
  const stale = typeof target === 'object' ? target : undefined;
  const recordId = typeof target === 'string' ? target : stale?.recordId;
  return {
    kind, message: CHANGED_ELSEWHERE, reason: 'changedElsewhere', recordId, ...(stale && { stale }),
  } as Extract<Failure, { kind: K }>;
}
