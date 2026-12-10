import { chained, isKind } from '../domain/errors';
import { errorChainTextWithModel } from '../domain/result';
import type { PendingSave } from './pendingSaves';
import { needsWriterFlush, stoppedShortLength } from './publishedBytes';
import type { Readback } from './sharedSaveRecovery';

type Placement = 'refused' | 'pending' | 'collision' | 'existing';
/** Only exact durable readback can clear ambiguity. A missing or partial readback is never negative proof. */
export function classifyPlacement(
  error: unknown, phase: 'before' | 'after', readback: Readback,
): Placement {
  if (readback === 'exact') return 'existing';
  if (phase === 'after') return 'pending';
  // An occupied name with invalid bytes can be abandoned, but cannot clear earlier ambiguity.
  if (isKind(error, 'EEXIST')) {
    return readback === 'different' || readback === 'invalid' ? 'collision' : 'pending';
  }
  if (isKind(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG', 'EACCES', 'ENOSPC', 'EROFS',
    'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV')) return 'refused';
  return 'pending';
}

export function combineErrors(context: string, first: unknown, second: unknown): Error {
  return first === undefined
    ? chained(context, second)
    : chained(`${context} (${errorChainTextWithModel(second)})`, first);
}

export function failedAttemptState(
  outcome: Placement, failure: unknown, phase: 'before' | 'after', ambiguous: boolean,
): PendingSave['status'] {
  if (needsWriterFlush(failure)) return 'needs-flush';
  if (stoppedShortLength(failure) !== undefined) return 'stopped-short';
  if (ambiguous) return 'pending';
  if (outcome === 'refused') return 'refused';
  if (phase === 'before' && !isKind(failure, 'EEXIST')) return 'unpublished';
  return 'pending';
}
