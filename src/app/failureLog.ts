/**
 * The failure log (Decision: a failure keeps its reason). When `debug.failureLog` is on, each failure is kept with
 * what the service itself said, on this PC only, and the oldest lines are trimmed once the log is over
 * `debug.failureLogBytes`.
 */
import { control } from '../control';
import { ok, type Result } from '../domain/result';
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

const size = (lines: FailureLine[]) => JSON.stringify(lines).length;

/** One failure longer than the whole cap keeps the start of its cause, so the log never passes the cap. */
function fitted(line: FailureLine): FailureLine {
  let cause = line.cause;
  while (cause && size([{ ...line, cause }]) > control.debug.failureLogBytes) {
    const over = size([{ ...line, cause }]) - control.debug.failureLogBytes;
    cause = cause.slice(0, Math.max(0, cause.length - over));
  }
  return { ...line, cause };
}

/** Append one failure; nothing is written when the log is switched off. Returns whether the PC kept it. */
export function recordFailure(local: LocalStore, line: FailureLine): Result<void> {
  if (!control.debug.failureLog) return ok(undefined);
  const lines = [...readFailures(local), fitted(line)];
  while (lines.length > 1 && size(lines) > control.debug.failureLogBytes) lines.shift();
  return local.write(KEY, lines);
}
