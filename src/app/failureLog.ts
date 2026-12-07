/**
 * Keeping a failure (Decision: a failure keeps its reason). Unless `debug.failureLog` is off, each failure is kept
 * with what the service itself said, on this PC only, in the failure log's own files (`src/backend/failureLog.ts`).
 */
import { control } from '../control';
import { ok, type Result } from '../domain/result';
import type { FailureLine, FailureLog } from '../ports';

/** Keep one failure when logging is on. Returns whether the PC could keep it. */
export function recordFailure(log: FailureLog | undefined, line: FailureLine): Result<void> {
  if (!control.debug.failureLog || !log) return ok(undefined);
  return log.record(line);
}

export const readFailures = (log: FailureLog | undefined): FailureLine[] => log?.read() ?? [];
