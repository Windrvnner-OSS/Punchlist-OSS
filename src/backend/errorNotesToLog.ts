import { chained } from '../domain/errors';
import { control } from '../control';
import type { FailureLog } from '../ports';
import { toStderr, type ErrorNote } from '../ports/errorNotes';

/**
 * Where `noted` errors go once a runtime exists (Decision: No error is thrown away): one line in the failure log, which
 * keeps what the error said. With the failure log switched off the note goes to stderr instead, so it is never lost. A
 * log that cannot be written throws, and `noted` then reports that on stderr beside the note.
 */
export function errorNotesTo(log: FailureLog, now: () => string = () => new Date().toISOString()) {
  return ({ what, text }: ErrorNote): void => {
    if (!control.debug.failureLog) {
      toStderr({ what, text });
      return;
    }
    const kept = log.record({ at: now(), what, id: 'ignored', cause: text });
    // biome-ignore lint/plugin: render-error allowance, area PR 2
    if (!kept.ok) throw chained(kept.error.message, kept.error);
  };
}
