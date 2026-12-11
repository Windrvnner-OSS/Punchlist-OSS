import os from 'node:os';
import path from 'node:path';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import type { FailureLog } from '../ports/failures';
import { writeFailureLine } from './failureLine';
import { sweepLeftovers } from './leftovers';

export interface StartSweepOptions {
  localPath: string;
  workPath: string;
  sharedPath: string;
  failures: FailureLog;
  clock: () => string;
  /** the host is stopping: the sweep ends rather than keep walking */
  stop: AbortSignal;
}

/**
 * Sweep dead-process files in this PC's state, work, and system temp folders. Keep the shared folder and its
 * ancestors untouched (#2156). A leftover that cannot be removed is logged with its error and startup goes on.
 */
export async function sweepAtStart(o: StartSweepOptions): Promise<void> {
  const note = (where: string, error: unknown) => {
    const cause = errorText(error);
    writeFailureLine(o.failures, { at: o.clock(), what: 'sweep leftovers', id: where, cause });
  };
  const skip = [o.sharedPath];
  const places = [
    { folder: o.localPath }, { folder: o.workPath }, { folder: path.dirname(o.localPath), depth: 2 },
    { folder: os.tmpdir(), depth: 1 },
  ];
  for (const { folder, depth } of places) {
    try {
      await sweepLeftovers(folder, { skip, depth, stop: o.stop, report: note });
    } catch (error) {
      note(folder, error);
    }
  }
}

/** This entry point is only for the private recovery folder, not shared replay. */
export async function sweepPrivateSaveTemps(folder: string): Promise<void> {
  await sweepLeftovers(folder, {
    depth: 1,
    workingPrefix: /^(?:sealed-working|(?:committed-)?pending-save\.[A-Za-z0-9_-]+\.json)\./,
    report: (where, error) => noted(error, `Sweeping private recovery temp ${where}`),
  });
}
