import { mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { unavailable, type Result } from '../domain/result';

const STALE_MS = 10_000;
const WAIT_MS = 5_000;
const RETRY_MS = 10;

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function isStale(lock: string): boolean {
  try {
    return Date.now() - statSync(lock).mtimeMs > STALE_MS;
  } catch {
    return false;
  }
}

/** Take the lock by creating its folder, which only one process can do; a lock left by a crash is broken once old. */
function acquire(lock: string, waitMs: number): boolean {
  try {
    mkdirSync(path.dirname(lock), { recursive: true });
  } catch {
    return false;
  }
  for (let waited = 0; waited <= waitMs; waited += RETRY_MS) {
    try {
      mkdirSync(lock);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      if (isStale(lock)) rmSync(lock, { recursive: true, force: true });
      else sleep(RETRY_MS);
    }
  }
  return false;
}

/**
 * Decision (#1739): runs of the program that read and rewrite the state file take turns, so two runs started together
 * never number deals from the same earlier state.
 */
export function withStateLock<T>(lock: string, change: () => Result<T>, waitMs = WAIT_MS): Result<T> {
  if (!acquire(lock, waitMs)) return unavailable('Another punchlist run is saving; try again');
  try {
    return change();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
