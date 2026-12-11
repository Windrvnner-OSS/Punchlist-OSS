import fs from 'node:fs';
import path from 'node:path';
import { sameFolder, unusable } from '../backend/teamFolderFiles';
import { makePrivateFolder, PRIVATE_FILE_MODE, replaceFile } from '../backend/temporaryFile.mjs';
import { errorText, fail, ok, settled, type Result } from '../domain/result';
import { FOLDER_CHANGE_WAIT_MS, STILL_SAVING } from '../app/folderReplacement';
import { noted, notedUnless } from '../ports/errorNotes';
import { chained, expected, isKind, whenSettled } from '../domain/errors';
import { checkedFolderOverlap } from '../backend/cleanupPaths';
import { decodeSavedText, retainLocalData } from '../backend/localDataFile';
import { nodeFolder } from '../backend/nodeFolder';

/** Close a backend, waiting at most `ms`; resolves true when it closed in time, false when the wait ran out. */
export function closeWithin(backend: { close(): Promise<unknown> }, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  return Promise.race([
    backend.close().then(
      () => true,
      (error) => {
        noted(error, 'closing the data');
        return true;
      },
    ),
    late,
  ]).finally(() => clearTimeout(timer));
}
/**
 * The settings in a file, or none when the file is missing (#1118). A file that is there but cannot be read as an
 * object of settings throws, so saving never replaces settings it could not read.
 */
function readSettings(file: string): { values: Record<string, unknown>; bytes: Buffer | null } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (isKind(error, 'ENOENT')) {
      expected(error, 'ENOENT');
      return { values: {}, bytes: null };
    }
    throw chained('The settings file can’t be read right now, so it was left as it is', error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeSavedText(bytes));
  } catch (error) {
    throw chained('The settings file isn’t valid settings, so it was left as it is', error);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('The settings file isn’t valid settings, so it was left as it is');
  }
  return { values: parsed as Record<string, unknown>, bytes };
}

/** Why the settings file cannot be read as settings, or null when it is absent or fine (#1739). */
export function settingsProblem(localPath: string): string | null {
  try {
    readSettings(path.join(localPath, 'settings.json'));
    return null;
  } catch (error) {
    return errorText(error);
  }
}

export const sharedFolderProblem = (folder: string, privateRoots: readonly string[]) =>
  checkedFolderOverlap('Punchlist folder', folder, privateRoots);

/** #2108: Keep the saved choice on disk until a new folder is selected. */
export function savedFolderOverlap(folder: string | null, privateRoots: readonly string[]): string | null {
  const problem = folder === null ? null : sharedFolderProblem(folder, privateRoots);
  return problem ? `${problem} Choose a new folder with \`punchlist team --folder <path>\`.` : null;
}

/** Keep the shared folder a person connected in this PC's settings.json, leaving its other settings as they are. */
export function saveSharedFolder(localPath: string, folder: string, privateRoots: readonly string[] = []) {
  const overlap = sharedFolderProblem(folder, [localPath, ...privateRoots]);
  if (overlap) throw new Error(overlap);
  const file = path.join(localPath, 'settings.json');
  const { values, bytes } = readSettings(file);
  const warning = Object.hasOwn(values, 'sharedFolder') && typeof values.sharedFolder !== 'string'
    ? retainLocalData(
      nodeFolder(localPath), 'settings.json', bytes, new Error('The saved Punchlist folder is not text'),
    )
    : undefined;
  try {
    makePrivateFolder(localPath);
    replaceFile(file, JSON.stringify({ ...values, sharedFolder: folder }, null, 2), { mode: PRIVATE_FILE_MODE });
  } finally {
    if (warning) noted(warning, 'saving the Punchlist folder settings');
  }
}

/** A switch is refused if the old backend is still saving at this deadline. */
const CHANGE_WAIT_MS = FOLDER_CHANGE_WAIT_MS;
/** Wait this long before reopening a folder that failed to start. */
export const REOPEN_EVERY_MS = 30_000;

type ClosableBackend = { close(): Promise<void> };
type Starter<B, R = B> = (folder: string, from: B | null) => R;
type FolderCheck = (folder: string) => string | null;
type FolderSelection = { check: FolderCheck; create?: true };
type KeeperOptions<B> = {
  localPath: string;
  privateRoots?: readonly string[];
  committed?: () => void;
  changed?: (backend: B | null) => void;
  ready?: (backend: B) => Promise<void>;
  exists?: (folder: string) => boolean;
  usable?: (folder: string) => string | null;
  now?: () => number;
  changeWait?: number;
  retryEvery?: number;
} & ({ start: Starter<B>; startReady?: never } | { start?: never; startReady: Starter<B, Promise<B>> });

/**
 * This PC's Punchlist folder and its backend follow three rules (#1739):
 * - `use` refuses a folder that cannot be listed or written to before changing anything. If the new backend fails
 *   to start, the previous one is restarted. The setting is saved only once the new backend runs.
 * - `reopen` never throws. An absent folder or failed backend leaves a reason in `state().missing` for the
 *   folder status.
 * - The host checks whether an unavailable folder can reopen. Failed starts are retried after 30 seconds.
 * The starter creates the backend, and `changed` reports the running backend or null.
 */
export function folderKeeper<B extends ClosableBackend>(options: KeeperOptions<B>) {
  return new FolderKeeper(options);
}

const refusedFolder = (reason: string) =>
  fail<void>({ kind: 'failed', message: `That folder can’t be used: ${reason}` });

class FolderKeeper<B extends ClosableBackend> {
  private folder: string | null;
  private current: B | null = null;
  private failed: { message: string; at?: number } | null = null;
  private busy = false;
  private change: Promise<unknown> = Promise.resolve();
  private closed = false;
  private lingering: Promise<void> | null = null;
  private recovering = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private draining: Promise<void> | undefined;
  // Reopening makes the original folder available but cannot certify the earlier failed drain.
  private drainRefusal: ReturnType<typeof refusedFolder> | null = null;

  constructor(private readonly options: KeeperOptions<B>) {
    const saved = savedFolder(options.localPath);
    this.folder = saved;
    try {
      const problem = savedFolderOverlap(saved, [options.localPath, ...(options.privateRoots ?? [])]);
      if (problem) {
        this.folder = null;
        this.failed = { message: problem, at: this.now() };
      }
    } catch (error) {
      this.refusedInspection(error);
    }
  }

  backend = () => this.current;
  changing = () => this.busy || !!this.lingering || this.recovering;

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private set(backend: B | null) {
    this.current = backend;
    if (backend) this.recovering = false;
    this.options.changed?.(backend);
  }

  private publish(candidate: B) {
    this.failed = null;
    this.set(candidate);
  }

  private refusedStart(error: unknown): false {
    this.failed = { message: errorText(error), at: this.now() };
    return false;
  }

  // #2108: A failed inspection is not a confirmed overlap or a failed backend start.
  private refusedInspection(error: unknown): false {
    this.failed = { message: errorText(error) };
    return false;
  }

  private canReopen(): boolean {
    const { closed, current, busy, lingering, recovering, folder, failed } = this;
    if (closed || current || busy || lingering || recovering || !folder) return false;
    if (!(this.options.exists ?? fs.existsSync)(folder)) return false;
    return failed?.at === undefined || this.now() - failed.at >= REOPEN_EVERY_MS;
  }

  async openReady(): Promise<boolean> {
    return this.canReopen() && this.transition(() => this.open(null));
  }

  // #1739: Close an unready candidate before any rollback can reopen the prior folder.
  private async prepare(folder: string, from: B | null): Promise<B> {
    const { start, startReady, ready } = this.options;
    const candidate = startReady ? await startReady(folder, from) : start(folder, from);
    try {
      await ready?.(candidate);
      return candidate;
    } catch (error) {
      await candidate.close().catch((error) => noted(error, 'closing a candidate'));
      throw error;
    }
  }

  // #2108: Recheck the paths when opening, including when restoring the previous runtime.
  private overlap = (folder: string) =>
    sharedFolderProblem(folder, [this.options.localPath, ...(this.options.privateRoots ?? [])]);

  private async open(from: B | null): Promise<boolean> {
    if (!this.folder || this.closed) return false;
    try {
      const overlap = this.overlap(this.folder);
      if (overlap) return this.refusedStart(new Error(overlap));
    } catch (error) {
      return this.refusedInspection(error);
    }
    try {
      const candidate = await this.prepare(this.folder, from);
      if (this.closed) {
        await candidate.close().catch((error) => noted(error, 'closing a candidate'));
        return false;
      }
      this.publish(candidate);
      return true;
    } catch (error) {
      return this.refusedStart(error);
    }
  }

  private async transition<T>(work: () => Promise<T>): Promise<T> {
    this.busy = true;
    const running = work();
    this.change = running;
    try {
      return await running;
    } finally {
      this.busy = false;
    }
  }

  /** Try the previous folder again once the backend that took too long has finished closing. */
  private async recover(from: B) {
    if (this.closed || this.current) {
      this.recovering = false;
      return;
    }
    this.recovering = true;
    if (!this.busy && await this.transition(() => this.open(from))) return;
    if (!this.closed) {
      this.recoveryTimer = setTimeout(() => { void this.recover(from); }, this.options.retryEvery ?? REOPEN_EVERY_MS);
    }
  }

  private async closeForSwitch(before: B): Promise<Result<void>> {
    this.set(null);
    // #1739: A failed drain must not authorize switching away from pending writes.
    const closing = settled(async () => {
      await before.close();
      return ok(undefined);
    }, (error) => {
      noted(error, 'closing the earlier data');
      this.refusedStart(error);
      this.drainRefusal = refusedFolder(errorText(error));
      return this.drainRefusal;
    });
    if (await closeWithin({ close: () => closing }, this.options.changeWait ?? CHANGE_WAIT_MS)) {
      const result = await closing;
      if (!result.ok) await this.restore(before);
      return result;
    }
    // #1739: Keep intake closed while the old backend can still write and until a replacement is ready.
    this.failed = { message: STILL_SAVING, at: this.now() };
    this.lingering = closing.then((result) => {
      this.lingering = null;
      if (result.ok) this.failed = null;
      return this.recover(before);
    });
    return fail({ kind: 'failed', message: STILL_SAVING });
  }

  private async changeTo(next: string, selection?: FolderSelection): Promise<Result<void>> {
    let made: string | undefined;
    try {
      if (!selection || selection.create) made = fs.mkdirSync(next, { recursive: true });
    } catch (error) {
      return refusedFolder(errorText(error));
    }
    const reason = (selection?.check ?? this.options.usable ?? unusable)(next);
    if (reason) {
      if (made) unmake(next, made);
      return refusedFolder(reason);
    }
    const before = this.current;
    const wasFailed = this.failed;
    if (before) {
      const closed = await this.closeForSwitch(before);
      if (!closed.ok) {
        if (made) unmake(next, made);
        return closed;
      }
    }
    const recheck = selection?.create ? undefined : selection?.check;
    return this.finishSwitch(next, before, made, wasFailed, recheck);
  }

  private async finishSwitch(
    next: string, before: B | null, made: string | undefined, wasFailed: typeof this.failed, existing?: FolderCheck,
  ) {
    let candidate: B | null = null;
    // #1739: A host target must still be a team folder after the old runtime has drained.
    try {
      if (this.closed) throw new Error('the app is closing');
      const problem = this.overlap(next) ?? existing?.(next);
      if (problem) throw new Error(problem);
      candidate = await this.prepare(next, before);
      if (this.closed) throw new Error('the app is closing');
      saveSharedFolder(this.options.localPath, next, this.options.privateRoots);
    } catch (error) {
      await candidate?.close().catch((error) => noted(error, 'closing a candidate'));
      if (made) unmake(next, made);
      this.failed = wasFailed;
      const diagnostic = errorText(error);
      const restoreFailure = before ? await this.restore(before) : null;
      return refusedFolder(restoreFailure
        ? `${diagnostic}. Restoring the previous folder failed: ${restoreFailure.message}`
        : diagnostic);
    }
    this.folder = next;
    this.options.committed?.();
    this.publish(candidate);
    return ok(undefined);
  }

  /** Roll back during the transition and capture any fresh failure before starting background recovery (#1739). */
  private async restore(before: B) {
    const savedFailure = this.failed;
    if (await this.open(before)) return null;
    const restoreFailure = this.failed;
    void this.recover(before);
    return restoreFailure !== savedFailure ? restoreFailure : null;
  }

  /** A supplied selection policy must explicitly allow directory creation (#1929). */
  use = async (next: string, selection?: FolderSelection): Promise<Result<void>> => {
    if (typeof next !== 'string' || !path.isAbsolute(next)) {
      return fail({ kind: 'invalid', message: 'Choose a folder on this PC.' });
    }
    if (this.closed || this.busy) {
      return fail({ kind: 'failed', message: 'The Punchlist folder is already being changed.' });
    }
    if (this.drainRefusal) return this.drainRefusal;
    try {
      const overlap = this.overlap(next);
      if (overlap) return refusedFolder(overlap);
    } catch (error) {
      return refusedFolder(errorText(error));
    }
    const same = this.folder !== null && sameFolder(next, this.folder);
    if (same && this.current) return ok(undefined);
    // #1739: Let rollback restore the original backend and its document tokens.
    if (this.lingering || (same && this.recovering)) return fail({ kind: 'failed', message: STILL_SAVING });
    return this.transition(() => this.changeTo(next, selection));
  };

  state(): { path: string | null; missing?: string } {
    const { folder, current, lingering, failed } = this;
    if (current) return { path: folder };
    if (!folder) return { path: null, ...(failed ? { missing: failed.message } : {}) };
    if (lingering) return { path: folder, missing: `${folder} is still being saved to.` };
    if (!(this.options.exists ?? fs.existsSync)(folder)) {
      const missing = `${folder} can’t be found. Is OneDrive running and signed in?`;
      // existsSync also returns false on inspection errors. Preserve a current diagnostic alongside the remedy.
      return { path: folder, missing: failed && failed.at === undefined ? `${missing} ${failed.message}` : missing };
    }
    return { path: folder, ...(failed ? { missing: `${folder} can’t be used: ${failed.message}` } : {}) };
  }

  private stopOpening() {
    this.closed = true;
    clearTimeout(this.recoveryTimer);
  }

  private takeBackend(): B | null {
    const current = this.current;
    if (current) this.set(null);
    return current;
  }

  drain(): Promise<void> {
    this.stopOpening();
    return this.draining ??= this.fullClose();
  }

  private async fullClose() {
    // #1739: A switch can move its old backend into lingering after drain starts.
    await whenSettled(this.change);
    await this.lingering;
    await this.takeBackend()?.close();
  }
}

/** Remove the empty directories created for a refused folder change. */
function unmake(folder: string, top: string) {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      noted(error, 'removing an empty folder');
      return;
    }
    if (dir === path.resolve(top) || path.dirname(dir) === dir) return;
  }
}

/** the shared folder a person connected on this PC, from its settings.json; null until they have */
export function savedFolder(localPath: string): string | null {
  let chosen: unknown;
  try {
    chosen = JSON.parse(fs.readFileSync(path.join(localPath, 'settings.json'), 'utf8'))?.sharedFolder;
  } catch (error) {
    notedUnless(error, 'reading the saved folder settings', 'ENOENT');
  }
  return typeof chosen === 'string' && chosen.trim() ? chosen.trim() : null;
}
