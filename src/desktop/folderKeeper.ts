import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { temporaryFileName } from '../backend/temporaryFile.mjs';
import { fail, ok, type Result } from '../domain/result';
import { FOLDER_CHANGE_WAIT_MS, STILL_SAVING } from '../app/folderReplacement';

/**
 * How long quitting waits for the backend's writes in flight (#1739). A write cut off at quit is recovered at next
 * start if its line is in this PC's copy and missing from the shared folder (logRepository's restore). An unsettled
 * journal entry is recognized as done if its line is found in this PC's copy. Otherwise it shows as interrupted
 * with Retry.
 */
export const CLOSE_WAIT_MS = 10_000;
/** Close a backend, waiting at most `ms`; resolves true when it closed in time, false when the wait ran out. */
export function closeWithin(backend: { close(): Promise<void> }, ms = CLOSE_WAIT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((done) => { timer = setTimeout(() => done(false), ms); });
  return Promise.race([backend.close().then(() => true, () => true), late]).finally(() => clearTimeout(timer));
}
/**
 * The settings in a file, or none when the file is missing (#1118). A file that is there but cannot be read as an
 * object of settings throws, so saving never replaces settings it could not read.
 */
function readSettings(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('The settings file can’t be read right now, so it was left as it is');
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // left null: refused below like any other content that is not settings
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('The settings file isn’t valid settings, so it was left as it is');
  }
  return parsed as Record<string, unknown>;
}

/** Keep the shared folder a person connected in this PC's settings.json, leaving its other settings as they are. */
export function saveSharedFolder(localPath: string, folder: string) {
  const file = path.join(localPath, 'settings.json');
  const temporary = temporaryFileName(file);
  const now = readSettings(file);
  fs.mkdirSync(localPath, { recursive: true });
  // Force the working file to disk before it replaces the settings (#217).
  try {
    fs.writeFileSync(temporary, JSON.stringify({ ...now, sharedFolder: folder }, null, 2), { flush: true });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch { /* Report the settings write failure even if the working file is held. */ }
    throw error;
  }
}

/** Check that the folder can be listed and written before changing the active folder. */
export function unusable(folder: string): string | null {
  const probe = path.join(folder, `.punchlist-${randomUUID()}.tmp`);
  try {
    fs.readdirSync(folder);
    fs.writeFileSync(probe, '');
    return null;
  } catch (error) {
    return plainReason(error);
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch { /* An empty probe that cannot be removed is ignored. */ }
  }
}

/** why a change of folder ended without one: the backend before it had not finished writing */
/** what the system's codes mean, in the words the screen uses: no error codes or system calls on screen (design.md) */
const REASONS: Record<string, string> = {
  EACCES: 'you don’t have permission to it',
  EPERM: 'you don’t have permission to it',
  EROFS: 'it is read-only',
  EEXIST: 'a file has that name',
  ENOTDIR: 'a file has that name',
  ENOENT: 'it isn’t there',
  EBUSY: 'it is in use',
  ENOSPC: 'the disk is full',
  ENAMETOOLONG: 'its path is too long',
  EIO: 'the drive can’t be read',
  ETIMEDOUT: 'it took too long to answer',
};
/** Explain a folder refusal in the language shown by the connect page. */
export function plainReason(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && REASONS[code] ? REASONS[code] : 'the records in it can’t be read';
}

/** A switch is refused if the old backend is still saving at this deadline. */
export const CHANGE_WAIT_MS = FOLDER_CHANGE_WAIT_MS;
/** A failed folder is retried at this interval while the connect page is open. */
export const REOPEN_EVERY_MS = 30_000;

type ClosableBackend = { close(): Promise<void> };
type Starter<B, R = B> = (folder: string, from: B | null) => R;
type FolderCheck = (folder: string) => string | null;
type KeeperOptions<B> = {
  localPath: string;
  committed?: () => void;
  changed: (backend: B | null) => void;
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
 *   connect page.
 * - The connect page asks `reopen` on each check. A folder that returns is connected at once, and a failed start
 *   is retried every 30 seconds.
 * The starter creates the backend, and `changed` reports the running backend or null.
 */
export function folderKeeper<B extends ClosableBackend>(options: KeeperOptions<B>) {
  return new FolderKeeper(options);
}

export function sameFolder(first: string, second: string): boolean {
  // Windows ignores the case of a path.
  const folderKey = (folder: string) => process.platform === 'win32'
    ? path.resolve(folder).toLowerCase() : path.resolve(folder);
  return folderKey(first) === folderKey(second);
}

const refusedFolder = (reason: string) =>
  fail<void>({ kind: 'failed', message: `That folder can’t be used: ${reason}` });

class FolderKeeper<B extends ClosableBackend> {
  private folder: string | null;
  private current: B | null = null;
  private failed: { message: string; at: number } | null = null;
  private busy = false;
  private change: Promise<unknown> = Promise.resolve();
  private closed = false;
  private lingering: Promise<void> | null = null;
  private recovering = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private draining: Promise<void> | undefined;
  private readonly calls = new WeakMap<B, Set<Promise<unknown>>>();

  constructor(private readonly options: KeeperOptions<B>) {
    this.folder = savedFolder(options.localPath);
  }

  backend = () => this.current;
  changing = () => this.busy || !!this.lingering || this.recovering;

  /** #1739: Native calls already admitted must finish against the backend that accepted them. */
  track<T>(work: Promise<T>): Promise<T> {
    if (!this.current) return work;
    const calls = this.calls.get(this.current) ?? new Set<Promise<unknown>>();
    this.calls.set(this.current, calls);
    calls.add(work);
    const release = () => { calls.delete(work); };
    void work.then(release, release);
    return work;
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private set(backend: B | null) {
    this.current = backend;
    if (backend) this.recovering = false;
    this.options.changed(backend);
  }

  private publish(candidate: B) {
    this.failed = null;
    this.set(candidate);
  }

  private refusedStart(error: unknown): false {
    this.failed = { message: plainReason(error), at: this.now() };
    return false;
  }

  private canReopen(): boolean {
    const { closed, current, busy, lingering, recovering, folder, failed } = this;
    if (closed || current || busy || lingering || recovering || !folder) return false;
    if (!(this.options.exists ?? fs.existsSync)(folder)) return false;
    return !failed || this.now() - failed.at >= REOPEN_EVERY_MS;
  }

  /** The Electron renderer starts synchronously when it already has a usable backend. */
  reopen(): boolean {
    if (!this.canReopen() || !this.options.start || this.options.ready) return false;
    try {
      this.publish(this.options.start(this.folder!, null));
      return true;
    } catch (error) {
      return this.refusedStart(error);
    }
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
      await candidate.close().catch(() => undefined);
      throw error;
    }
  }

  private async open(from: B | null): Promise<boolean> {
    if (!this.folder || this.closed) return false;
    try {
      const candidate = await this.prepare(this.folder, from);
      if (this.closed) {
        await candidate.close().catch(() => undefined);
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

  private async closeAdmitted(backend: B) {
    const calls = this.calls.get(backend);
    if (calls?.size) await Promise.allSettled(calls);
    await backend.close();
  }

  private async closeForSwitch(before: B): Promise<boolean> {
    this.set(null);
    const closing = this.closeAdmitted(before).catch(() => undefined);
    if (await closeWithin({ close: () => closing }, this.options.changeWait ?? CHANGE_WAIT_MS)) return true;
    // #1739: Keep intake closed while the old backend can still write and until a replacement is ready.
    this.lingering = closing;
    this.failed = { message: STILL_SAVING, at: this.now() };
    void closing.then(() => {
      this.lingering = null;
      this.failed = null;
      return this.recover(before);
    });
    return false;
  }

  private async changeTo(next: string, existing?: FolderCheck): Promise<Result<void>> {
    let made: string | undefined;
    try {
      if (!existing) made = fs.mkdirSync(next, { recursive: true });
    } catch (error) {
      return refusedFolder(plainReason(error));
    }
    const reason = (existing ?? this.options.usable ?? unusable)(next);
    if (reason) {
      if (made) unmake(next, made);
      return refusedFolder(reason);
    }
    const before = this.current;
    const wasFailed = this.failed;
    if (before && !await this.closeForSwitch(before)) {
      if (made) unmake(next, made);
      return fail({ kind: 'failed', message: STILL_SAVING });
    }
    return this.finishSwitch(next, before, made, wasFailed, existing);
  }

  private async finishSwitch(
    next: string, before: B | null, made: string | undefined, wasFailed: typeof this.failed, existing?: FolderCheck,
  ) {
    let candidate: B | null = null;
    // #1739: A host target must still be a team folder after the old runtime has drained.
    const problem = existing?.(next);
    try {
      if (this.closed) throw new Error('The app is closing');
      if (problem) throw new Error(problem);
      candidate = await this.prepare(next, before);
      if (this.closed) throw new Error('The app is closing');
      saveSharedFolder(this.options.localPath, next);
    } catch (error) {
      await candidate?.close().catch(() => undefined);
      if (made) unmake(next, made);
      this.failed = wasFailed;
      if (before && !await this.open(before)) void this.recover(before);
      return refusedFolder(this.closed ? 'the app is closing' : problem ?? plainReason(error));
    }
    this.folder = next;
    this.options.committed?.();
    this.publish(candidate);
    return ok(undefined);
  }

  /** With an existing-folder check, refuse an absent target instead of creating it (#1739). */
  use = async (next: string, existing?: FolderCheck): Promise<Result<void>> => {
    if (typeof next !== 'string' || !path.isAbsolute(next)) {
      return fail({ kind: 'invalid', message: 'Choose a folder on this PC.' });
    }
    if (this.closed || this.busy) {
      return fail({ kind: 'failed', message: 'The Punchlist folder is already being changed.' });
    }
    const same = this.folder !== null && sameFolder(next, this.folder);
    if (same && this.current) return ok(undefined);
    // #1739: Let rollback restore the original backend and its document tokens.
    if (this.lingering || (same && this.recovering)) return fail({ kind: 'failed', message: STILL_SAVING });
    return this.transition(() => this.changeTo(next, existing));
  };

  state(): { path: string | null; missing?: string } {
    const { folder, current, lingering, failed } = this;
    if (!folder || current) return { path: folder };
    if (lingering) return { path: folder, missing: `${folder} is still being saved to.` };
    if (!(this.options.exists ?? fs.existsSync)(folder)) {
      return { path: folder, missing: `${folder} can’t be found. Is OneDrive running and signed in?` };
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

  /** Electron has a bounded wait for the transition and for closing its backend. */
  async close(ms = CLOSE_WAIT_MS): Promise<void> {
    this.stopOpening();
    await closeWithin({ close: async () => { await Promise.all([this.change, this.lingering]); } }, ms);
    const current = this.takeBackend();
    if (current) await closeWithin(current, ms);
  }

  drain(): Promise<void> {
    this.stopOpening();
    return this.draining ??= this.fullClose();
  }

  private async fullClose() {
    // #1739: A switch can move its old backend into lingering after drain starts.
    await this.change.catch(() => undefined);
    await this.lingering;
    await this.takeBackend()?.close();
  }
}

/** Remove the empty directories created for a refused folder change. */
function unmake(folder: string, top: string) {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    if (dir === path.resolve(top) || path.dirname(dir) === dir) return;
  }
}

/** the shared folder a person connected on this PC, from its settings.json; null until they have */
export function savedFolder(localPath: string): string | null {
  let chosen: unknown;
  try {
    chosen = JSON.parse(fs.readFileSync(path.join(localPath, 'settings.json'), 'utf8')).sharedFolder;
  } catch { /* The install has no readable saved folder. */ }
  return typeof chosen === 'string' && chosen.trim() ? chosen.trim() : null;
}
