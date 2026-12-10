/**
 * The failure log (Decision: the failure log is kept in its own log file, not in preferences.json). One JSON line per
 * failure in numbered files `failures.<n>.jsonl` in this PC's local folder, kept and trimmed like the usage log
 * (`numberedLog.ts`) at `debug.failureLogBytes` of UTF-8. One line too long to fit on its own has its cause cut at a
 * character boundary.
 */
import { z } from 'zod';
import { control } from '../control';
import { expected } from '../domain/errors';
import { fail, failedWith, failureText, ok, type Result } from '../domain/result';
import type { FailureLine, FailureLog } from '../ports/failures';
import { numberedLog, type NumberedFolder } from './numberedLog';

const lineSchema = z.object({
  at: z.string(), what: z.string(), id: z.string(), cause: z.string(), reply: z.string().optional(),
});
/** A line is added after a newline, so a torn line another process left stays apart from it, and ends with one. */
const FRAMING_BYTES = 2;
const lineBytes = (line: FailureLine) => Buffer.byteLength(JSON.stringify(line));

/** Round a cut between the two halves of a supplementary character down to its start. */
function prefixAt(cause: string, end: number): string {
  const cutsPair = end > 0 && (cause.codePointAt(end - 1) ?? 0) > 0xffff;
  return cause.slice(0, cutsPair ? end - 1 : end);
}

/** The longest prefix of `text` that keeps `line` within `room` bytes, cut at a character boundary. */
function longestFit(line: FailureLine, field: 'cause' | 'reply', room: number): FailureLine {
  const text = line[field] ?? '';
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...line, [field]: prefixAt(text, middle) };
    if (lineBytes(candidate) <= room) low = middle;
    else high = middle - 1;
  }
  return { ...line, [field]: prefixAt(text, low) };
}

/** Decision: trim only what cannot fit on its own: the rejected reply first, then the cause. */
function fitted(line: FailureLine, room: number): FailureLine | null {
  if (lineBytes(line) <= room) return line;
  const bare = { ...line, cause: '', ...(line.reply === undefined ? {} : { reply: '' }) };
  if (lineBytes(bare) > room) return null;
  const noReply = line.reply === undefined ? line : { ...line, reply: '' };
  if (lineBytes(noReply) > room) return longestFit(noReply, 'cause', room);
  return longestFit(line, 'reply', room);
}

function readLine(raw: string, name: string, index: number): FailureLine {
  try {
    const parsed = lineSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch (error) {
    // a damaged line does not cost the other lines in the file: it is returned as it is
    expected(error, SyntaxError);
  }
  return { at: '', what: 'damaged failure log line', id: `${name}:${index + 1}`, cause: raw };
}

export function failureLog(local: NumberedFolder): FailureLog {
  const files = numberedLog(local, 'failures', () => control.debug.failureLogBytes);
  return {
    record(line): Result<void> {
      const newest = fitted(line, control.debug.failureLogBytes - FRAMING_BYTES);
      if (!newest) return fail({ kind: 'failed', message: 'The failure details do not fit in the log' });
      try {
        files.append(`\n${JSON.stringify(newest)}\n`);
        return ok(undefined);
      } catch (error) {
        return failedWith('Could not append the failure log', error);
      }
    },
    read() {
      // Each file is split on its own, so a torn last line of one file never joins the first of the next.
      return files.read().flatMap(({ name, text, unreadable }) => {
        if (unreadable !== undefined) {
          return [{ at: '', what: 'unreadable failure log file', id: name, cause: unreadable }];
        }
        return text.split('\n').flatMap((raw, index) => (raw === '' ? [] : [readLine(raw, name, index)]));
      });
    },
  };
}

/** The stderr fallback never writes to the failure log, and model reply details stay in the log only. */
export function writeFailureLine(log: FailureLog, line: FailureLine, diagnostic?: string): void {
  const kept = log.record(line);
  if (!kept.ok) {
    // Ordinary lines use their cause. Model callers supply a diagnostic without reply-specific details.
    const shown = diagnostic ?? line.cause;
    console.error(`failure log not written (${failureText(kept.error)}):`, line.what, line.id, shown);
  }
}
