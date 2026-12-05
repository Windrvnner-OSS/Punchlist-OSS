import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { unavailable, type Result } from '../domain/result';

const STALE_MS = 10_000;
const WAIT_MS = 5_000;
const RETRY_MS = 10;
const OWNER_FILE = 'owner';

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** `pid:token` of the run that holds the lock, or undefined while it is still being written. */
function ownerOf(lock: string): string | undefined {
  try {
    return readFileSync(path.join(lock, OWNER_FILE), 'utf8');
  } catch {
    return undefined;
  }
}

function alive(owner: string | undefined): boolean {
  const pid = Number(owner?.split(':')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What a run saw of a lock it thinks is abandoned: old, and its owner no longer running. */
export function observeStale(lock: string): { owner: string | undefined } | undefined {
  try {
    if (Date.now() - statSync(lock).mtimeMs <= STALE_MS) return undefined;
  } catch {
    return undefined;
  }
  const owner = ownerOf(lock);
  return alive(owner) ? undefined : { owner };
}

/**
 * Take an abandoned lock away by renaming it to a name only this run uses: of several runs that saw it, one rename
 * wins. A winner that finds a different owner inside took a lock someone just made, and puts it back.
 */
export function recoverStale(lock: string, seen: { owner: string | undefined }): void {
  const taken = `${lock}.${randomUUID()}`;
  try {
    renameSync(lock, taken);
  } catch {
    return;
  }
  if (ownerOf(taken) === seen.owner) {
    rmSync(taken, { recursive: true, force: true });
    return;
  }
  try {
    renameSync(taken, lock);
  } catch {
    rmSync(taken, { recursive: true, force: true });
  }
}

/** Take the lock by creating its folder, which only one process can do. */
function acquire(lock: string, waitMs: number, token: string): boolean {
  try {
    mkdirSync(path.dirname(lock), { recursive: true });
  } catch {
    return false;
  }
  for (let waited = 0; waited <= waitMs; waited += RETRY_MS) {
    try {
      mkdirSync(lock);
      writeFileSync(path.join(lock, OWNER_FILE), token);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      const seen = observeStale(lock);
      if (seen) recoverStale(lock, seen);
      else sleep(RETRY_MS);
    }
  }
  return false;
}

/**
 * Decision (#1739): runs of the program that read and rewrite the state file take turns, so two runs started together
 * never number deals from the same earlier state. A lock a crashed run left is taken over by one run only.
 */
export function withStateLock<T>(lock: string, change: () => Result<T>, waitMs = WAIT_MS): Result<T> {
  const token = `${process.pid}:${randomUUID()}`;
  if (!acquire(lock, waitMs, token)) return unavailable('Another punchlist run is saving; try again');
  try {
    return change();
  } finally {
    if (ownerOf(lock) === token) rmSync(lock, { recursive: true, force: true });
  }
}
