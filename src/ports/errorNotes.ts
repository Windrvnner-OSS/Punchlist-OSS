/**
 * Where an error that is ignored on purpose is recorded (Decision: No error is thrown away). The runtime installs the
 * failure log; with none installed a note is one line on stderr.
 */
import { errorChainText } from '../domain/result';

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
const toStderr: Sink = ({ what, text }) => {
  if (!stderrWatched) {
    stderrWatched = true;
    process.stderr.on('error', () => undefined);
  }
  process.stderr.write(`${what}: ${text}\n`);
};

let sink: Sink = toStderr;

/** Record notes with `next`, or on stderr again when given nothing. */
export function installErrorNotes(next: Sink | undefined): void {
  sink = next ?? toStderr;
}

/** An error ignored on purpose. It is recorded, never thrown away, and recording it never throws. */
export function noted(error: unknown, what: string): void {
  // a call a stop ended is no failure (src/backend/stopCut.ts), as VS Code's error handler skips a cancellation
  if ((error as { stopCut?: unknown } | null)?.stopCut === true) return;
  const note = { what, text: errorChainText(error) };
  try {
    sink(note);
  } catch (sinkFailure) {
    // the sink broke: say so and still say what the ignored error said
    toStderr({ what: `a note could not be kept (${errorChainText(sinkFailure)}) ${what}`, text: note.text });
  }
}
