/**
 * The failure log (Decision: a failure keeps its reason). When `debug.failureLog` is on, each failure is kept with
 * what the service itself said, on this PC only, and the oldest lines are trimmed once the log is over
 * `debug.failureLogBytes`.
 */
import { control } from '../control';
import type { LocalStore } from '../ports';

export interface FailureLine {
  at: string;
  /** what was being done, such as "draft" */
  what: string;
  /** the record it was done for */
  id: string;
  /** the failure's words, with what the service said */
  cause: string;
}

const KEY = 'failure-log';

export function readFailures(local: LocalStore): FailureLine[] {
  const kept = local.read(KEY);
  return Array.isArray(kept) ? kept as FailureLine[] : [];
}

/** Append one failure; nothing is written when the log is switched off. */
export function recordFailure(local: LocalStore, line: FailureLine): void {
  if (!control.debug.failureLog) return;
  const lines = [...readFailures(local), line];
  while (lines.length > 1 && JSON.stringify(lines).length > control.debug.failureLogBytes) lines.shift();
  local.write(KEY, lines);
}
