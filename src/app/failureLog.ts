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

/** One failure longer than the whole cap keeps the longest start of its cause that fits, so the log never passes it. */
function fitted(line: FailureLine): FailureLine {
  const cap = control.debug.failureLogBytes;
  const fits = (length: number) => size([{ ...line, cause: line.cause.slice(0, length) }]) <= cap;
  let low = 0;
  let high = line.cause.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return { ...line, cause: line.cause.slice(0, low) };
}

/** Append one failure; nothing is written when the log is switched off. Returns whether the PC kept it. */
export function recordFailure(local: LocalStore, line: FailureLine): Result<void> {
  if (!control.debug.failureLog) return ok(undefined);
  const lines = [...readFailures(local), fitted(line)];
  while (lines.length > 1 && size(lines) > control.debug.failureLogBytes) lines.shift();
  return local.write(KEY, lines);
}
