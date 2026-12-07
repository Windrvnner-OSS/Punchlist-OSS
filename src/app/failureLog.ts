/**
 * The failure log (Decision: a failure keeps its reason). Unless `debug.failureLog` is off, each failure is kept with
 * what the service itself said, on this PC only. The log never passes `debug.failureLogBytes` (UTF-8 bytes): the
 * oldest lines go first, and one line too long on its own has its cause cut at a character boundary.
 */
import { control } from '../control';
import { fail, ok, type Result } from '../domain/result';
import type { LocalStore } from '../ports';

interface FailureLine {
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

const lineBytes = (line: FailureLine) => Buffer.byteLength(JSON.stringify(line));

/** Round a cut between the two halves of a supplementary character down to its start. */
function prefixAt(cause: string, end: number): string {
  const cutsPair = end > 0 && (cause.codePointAt(end - 1) ?? 0) > 0xffff;
  return cause.slice(0, cutsPair ? end - 1 : end);
}

/** Decision: trim only the cause of a failure that cannot fit on its own. */
function fitted(line: FailureLine, room: number): FailureLine | null {
  if (lineBytes(line) <= room) return line;
  if (lineBytes({ ...line, cause: '' }) > room) return null;

  let low = 0;
  let high = line.cause.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...line, cause: prefixAt(line.cause, middle) };
    if (lineBytes(candidate) <= room) low = middle;
    else high = middle - 1;
  }
  return { ...line, cause: prefixAt(line.cause, low) };
}

/** Decision: Keep the newest suffix that fits, counting the JSON array's brackets and commas. */
function newestThatFit(older: FailureLine[], newest: FailureLine, room: number): FailureLine[] {
  let remaining = room - lineBytes(newest);
  let first = older.length;
  while (first > 0) {
    const cost = 1 + lineBytes(older[first - 1]);
    if (cost > remaining) break;
    remaining -= cost;
    first--;
  }
  return [...older.slice(first), newest];
}

/** Append one failure when enabled. Returns whether the PC could keep it. */
export function recordFailure(local: LocalStore, line: FailureLine): Result<void> {
  if (!control.debug.failureLog) return ok(undefined);
  const room = control.debug.failureLogBytes - 2;
  const newest = fitted(line, room);
  if (!newest) return fail({ kind: 'failed', message: 'The failure details do not fit in the log' });
  return local.write(KEY, newestThatFit(readFailures(local), newest, room));
}
