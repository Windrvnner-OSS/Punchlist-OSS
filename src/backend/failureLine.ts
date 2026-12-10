import { failureText } from '../domain/result';
import type { FailureLine, FailureLog } from '../ports/failures';

// Its own module: the model-call code and the startup sweep both write failure lines, and neither may pull in the
// failure log's file handling (zod, the numbered folder), which the built meaning worker must stay free of.

/** The stderr fallback never writes to the failure log, and model reply details stay in the log only. */
export function writeFailureLine(log: FailureLog, line: FailureLine, diagnostic?: string): void {
  const kept = log.record(line);
  if (!kept.ok) {
    // Ordinary lines use their cause. Model callers supply a diagnostic without reply-specific details.
    const shown = diagnostic ?? line.cause;
    console.error(`failure log not written (${failureText(kept.error)}):`, line.what, line.id, shown);
  }
}
