import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expected } from '../domain/errors';
import { errorText } from '../domain/result';
import type { FailureLog } from '../ports/failures';
import { noted, notedUnless } from '../ports/errorNotes';
import { writeFailureLine } from './failureLine';
import { sweepLeftovers } from './leftovers';
import { parseRecoveryState, recoveryInput, type RecoveryState } from './pendingSaveState';
import { flushPublishedDirectory, readAndFlushPublished } from './publishedBytes';
import { parsePublishedName } from './sealedSave';

export interface StartSweepOptions {
  localPath: string;
  workPath: string;
  sharedPath: string;
  /** this install's id: the only owner of staging folders removed from the team folder */
  installId: string;
  failures: FailureLog;
  clock: () => string;
  /** the host is stopping: the sweep ends rather than keep walking */
  stop: AbortSignal;
}

/**
 * Remove what a process that is gone left in the places the app writes (#2040): this PC's own folders, the program's
 * home (its saved state and deal numbers), the system temp folder, and this install's staging folders in the team
 * folder. Another PC's, a person's files and a running command's working files are never touched (`leftovers.ts`).
 * A leftover that cannot be removed is written to the failure log with its real error; the start goes on.
 */
/** The folder as the disk has it, links resolved; as given when it is not there yet. */
const physical = (folder: string) => {
  try {
    return fs.realpathSync.native(folder);
  } catch (error) {
    notedUnless(error, 'resolving a folder', 'ENOENT');
    return path.resolve(folder);
  }
};

/** Whether `folder` is `parent` or lies inside it. */
const inside = (folder: string, parent: string) => {
  const relative = path.relative(parent, folder);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export async function sweepAtStart(o: StartSweepOptions): Promise<void> {
  const note = (where: string, error: unknown) => {
    const cause = errorText(error);
    writeFailureLine(o.failures, { at: o.clock(), what: 'sweep leftovers', id: where, cause });
  };
  // the team folder holds other PCs' files: only this install's staging folders there are ever removed. Every path is
  // made physical first, so a link to the team folder cannot hide it from the exclusion.
  const skip = [physical(o.sharedPath)];
  const places: [string, Parameters<typeof sweepLeftovers>[1]][] = [
    [o.localPath, { skip }], [o.workPath, { skip }], [path.dirname(o.localPath), { depth: 2, skip }],
    [os.tmpdir(), { depth: 1 }], [path.join(o.sharedPath, 'attachments'), { owner: o.installId }],
  ];
  for (const [place, options] of places) {
    const folder = physical(place);
    if (inside(folder, skip[0]) && options?.owner === undefined) continue;
    try {
      await sweepLeftovers(folder, { ...options, stop: o.stop, report: note });
    } catch (error) {
      note(folder, error);
    }
  }
}

function readRecoveryState(file: string, stem: string): RecoveryState | null {
  try {
    return parseRecoveryState(stem, fs.readFileSync(file, 'utf8'));
  } catch (error) {
    expected(error, 'ENOENT');
    return null;
  }
}

function unreservedInput(at: string, stem: string): boolean {
  const dir = path.dirname(at);
  const input = path.basename(at);
  // Read draft first: a commit can move the only live reference from draft to receipt, never the reverse.
  const draftPath = path.join(dir, `${stem}.json`);
  const draft = readRecoveryState(draftPath, stem);
  const receiptPath = path.join(dir, `committed-${stem}.json`);
  const receipt = readRecoveryState(receiptPath, stem);
  if (receipt?.input === input) return false;
  if (!draft || draft.input !== input) return true;
  if (!retiresDraft(receipt, draft)) return false;
  // A visible receipt could have landed before its directory flush. Prove it before deleting the draft.
  const durable = parseRecoveryState(stem, readAndFlushPublished(receiptPath).bytes.toString('utf8'));
  if (!retiresDraft(durable, draft)) return false;
  fs.rmSync(draftPath, { force: true });
  flushPublishedDirectory(dir);
  return true;
}

function retiresDraft(receipt: RecoveryState | null, draft: RecoveryState): boolean {
  const digest = receipt?.retiredDigest;
  return receipt !== null && digest !== undefined && receipt.binding === draft.binding &&
    parsePublishedName(receipt.target)?.digest === digest && parsePublishedName(draft.target)?.digest === digest;
}

/** This entry point is only for the private recovery folder, not shared replay. */
export async function sweepPrivateSaveTemps(folder: string): Promise<void> {
  await sweepLeftovers(folder, {
    depth: 1,
    recovery: { pattern: recoveryInput, unreserved: unreservedInput },
    workingPrefix: /^(?:sealed-working|(?:committed-)?pending-save(?:-[a-f0-9]{64})?\.[A-Za-z0-9_-]+\.json)\./,
    report: (where, error) => noted(error, `Sweeping private recovery file ${where}`),
  });
}
