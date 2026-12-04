import type { Failure, StaleValues } from '../domain/result';

/** The refusal used when a field no longer holds the value its text was typed over. */
export const CHANGED_ELSEWHERE = 'Changed elsewhere';

/** That refusal, with its cause on it, as the kind it is given where it is raised. */
export function changedElsewhere<K extends 'conflict' | 'rejected'>(
  kind: K, stale?: StaleValues,
): Extract<Failure, { kind: K }> {
  return {
    kind, message: CHANGED_ELSEWHERE, reason: 'changedElsewhere', ...(stale && { stale }),
  } as Extract<Failure, { kind: K }>;
}

export function isChangedElsewhere(error: { kind: string; reason?: string } | undefined): boolean {
  return error?.reason === 'changedElsewhere';
}
