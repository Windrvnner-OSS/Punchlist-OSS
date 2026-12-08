import os from 'node:os';
import path from 'node:path';
import { errorText } from '../domain/result';
import type { FailureLog } from '../ports/failures';
import { sweepLeftovers } from './leftovers';

export interface StartSweepOptions {
  localPath: string;
  workPath: string;
  sharedPath: string;
  /** this install's id: the only owner of staging folders removed from the team folder */
  installId: string;
  failures: FailureLog;
  clock: () => string;
}

/**
 * Remove what a process that is gone left in the places the app writes (#2036): this PC's own folders, the program's
 * home (its saved state and deal numbers), the system temp folder, and this install's staging folders in the team
 * folder. Another PC's, a person's files and a running command's working files are never touched (`leftovers.ts`).
 * A leftover that cannot be removed is written to the failure log with its real error; the start goes on.
 */
export async function sweepAtStart(o: StartSweepOptions): Promise<void> {
  const note = (where: string, error: unknown) => {
    o.failures.record({ at: o.clock(), what: 'sweep leftovers', id: where, cause: errorText(error) });
  };
  const places: [string, Parameters<typeof sweepLeftovers>[1]][] = [
    [o.localPath, {}], [o.workPath, {}], [path.dirname(o.localPath), { depth: 2 }], [os.tmpdir(), { depth: 1 }],
    [path.join(o.sharedPath, 'attachments'), { owner: o.installId }],
  ];
  for (const [folder, options] of places) {
    try {
      await sweepLeftovers(folder, { ...options, report: note });
    } catch (error) {
      note(folder, error);
    }
  }
}
