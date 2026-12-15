/**
 * Where an error that is ignored on purpose is recorded (Decision: No error is thrown away). The runtime installs the
 * failure log; with none installed a note is one line on stderr.
 */
import { errorText, resultError, type Result } from '../domain/result';
import { isKind, type ErrorKind } from '../domain/errors';

export interface ErrorNote {
  /** what was being done */
  what: string;
  /** what the error said, with every error in its cause chain */
  text: string;
}

type Sink = (note: ErrorNote) => void;

let stderrWatched = false;

/**
 * A note's last place is stderr. A closed pipe reports EPIPE as an event, not from write(), so it is listened for
 * once: with nowhere left to write, losing that one line must not end the process.
 */
export const toStderr: Sink = ({ what, text }) => {
  if (!stderrWatched) {
    stderrWatched = true;
    process.stderr.on('error', () => undefined);
  }
  process.stderr.write(`${what}: ${text}\n`);
};

let sink: Sink = toStderr;
let recording = false;

/** Record notes with `next`, or on stderr again when given nothing. */
export function installErrorNotes(next: Sink | undefined): void {
  sink = next ?? toStderr;
}

/** An error's words for a note: formatting it must never throw, or the note would be lost with the error. */
function textOf(error: unknown): string {
  try {
    return errorText(error);
  } catch (formatting) {
    return `an error that could not be turned into text (${Object.prototype.toString.call(formatting)})`;
  }
}

/** An error ignored on purpose when it is one of the usual `kinds` (say, a missing file), and noted when it is not. */
export function notedUnless(error: unknown, what: string, ...kinds: ErrorKind[]): void {
  if (!isKind(error, ...kinds)) noted(error, what);
}

/** A failed result the caller reports as "cannot be read": its failure is noted, and the result is returned as is. */
export function notedFailure<T>(result: Result<T>, what: string): Result<T> {
  if (!result.ok) noted(resultError(result.error), what);
  return result;
}

/** An error ignored on purpose. It is recorded, never thrown away, and recording it never throws. */
export function noted(error: unknown, what: string): void {
  // a call a stop ended is no failure (src/backend/stopCut.ts), as VS Code's error handler skips a cancellation
  if ((error as { stopCut?: unknown } | null)?.stopCut === true) return;
  recordNote({ what, text: textOf(error) });
}

/** Record an already formatted note, including notes received from a worker. */
export function recordNote(note: ErrorNote): void {
  // a note made while a note is being kept (the log's own write failing) goes to stderr: it cannot loop
  if (recording) {
    toStderr(note);
    return;
  }
  recording = true;
  try {
    sink(note);
  } catch (sinkFailure) {
    // the sink broke: say so and still say what the ignored error said
    toStderr({ what: `a note could not be kept (${textOf(sinkFailure)}) ${note.what}`, text: note.text });
  } finally {
    recording = false;
  }
}
