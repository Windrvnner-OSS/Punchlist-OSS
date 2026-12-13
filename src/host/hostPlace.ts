import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { hasTeamRecords, sameFolder, unusable } from '../backend/teamFolderFiles';
import { errorText, fail, invalid, ok, rejected, settled, unavailable, type Result } from '../domain/result';
import type { SharedPlace, SharedFolderStatus } from '../ports';
import type { Install } from './install';
import { sharedFolderProblem } from './folderKeeper';
import { otherPrivateRoots } from './platform';
import { requestFailed } from './requestFailed';
import type { FolderRuntime } from './runtime';

type ChangeFolder = (folder: string) => Promise<Result<void>>;

export function teamFolderProblem(folder: string, allowEmpty = false): string | null {
  try {
    const entries = readdirSync(folder, { withFileTypes: true });
    if (!(allowEmpty && entries.length === 0) && !hasTeamRecords(entries)) return 'it does not hold Punchlist records';
    return unusable(folder, true);
  } catch (error) {
    return errorText(error);
  }
}

export function hostPlace(
  install: Install, status: () => Pick<SharedFolderStatus, 'path' | 'missing'>, use: ChangeFolder,
): SharedPlace {
  return {
    get: () => settled(async () => {
      const found = await install.findTeamFolders();
      return ok({ ...status(), found, suggested: install.places().suggested });
    }),
    use: (folder) => settled(async () => {
      if (!path.isAbsolute(folder)) return fail(invalid('Choose a folder on this PC.'));
      // #2108: Reject before a write probe or a switch reservation.
      const places = install.places();
      const roots = [places.localPath, ...otherPrivateRoots(places, install.preferencesPath)];
      const overlap = sharedFolderProblem(folder, roots);
      if (overlap) return fail(invalid(overlap));
      const current = status().path;
      if (current === null) return use(folder);
      if (sameFolder(current, folder)) return ok(undefined);
      const problem = teamFolderProblem(folder);
      return problem ? fail(invalid(`That folder can’t be used: ${problem}.`)) : use(folder);
    }),
  };
}

interface Reply {
  admitting: boolean;
  folder?: string;
}

export interface FolderReply<T> {
  result: Result<Result<T>>;
  switchResult?: Result<void>;
  skippedFolder?: string;
}

// #1739: Reserve the switch in the requesting command and close admission until dispatch and finalization finish.
export function hostFolderRequests(active: () => FolderRuntime | null, change: ChangeFolder) {
  const replies = new AsyncLocalStorage<Reply>();
  let reserved: Reply | undefined;
  let inFlight = 0;

  async function accept<T>(work: (runtime: FolderRuntime) => Promise<Result<T>>, signal?: AbortSignal) {
    const runtime = active();
    if (!runtime || signal?.aborted) return unavailable('The Punchlist host cannot accept this request.');
    if (reserved) return unavailable('The Punchlist folder is being changed.');
    const reply = replies.getStore();
    inFlight++;
    if (reply) reply.admitting = true;
    try {
      return await runtime.accept(() => work(runtime));
    } finally {
      if (reply) reply.admitting = false;
      inFlight--;
    }
  }

  async function use(folder: string): Promise<Result<void>> {
    const reply = replies.getStore();
    if (!active() || reserved || (reply && !reply.admitting)) {
      return unavailable('The Punchlist folder cannot be changed right now.');
    }
    if (inFlight > (reply ? 1 : 0)) {
      return fail(rejected('The Punchlist folder can’t change while a command is running.'));
    }
    if (!reply) return change(folder);
    reply.folder = folder;
    reserved = reply;
    return ok(undefined);
  }

  async function withReply<T>(
    dispatch: () => Promise<Result<Result<T>>>, signal: AbortSignal,
  ): Promise<FolderReply<T>> {
    const reply: Reply = { admitting: false };
    try {
      const result = await replies.run(reply, dispatch);
      if (!result.ok || !result.value.ok || !reply.folder) return { result };
      if (signal.aborted) return { result, skippedFolder: reply.folder };
      // The dispatch has left runtime.accept, so teardown cannot wait on itself.
      const folder = reply.folder;
      const switchResult = active()
        ? await settled(() => change(folder), requestFailed)
        : unavailable('The Punchlist folder cannot be changed right now.');
      return { result, switchResult };
    } finally {
      if (reserved === reply) reserved = undefined;
    }
  }

  // #1739: Only the requesting dispatch can see the reserved selection.
  function pendingFolder() {
    const reply = replies.getStore();
    if (reply?.admitting && reply === reserved) return reply.folder;
  }
  return { accept, use, withReply, pendingFolder };
}
