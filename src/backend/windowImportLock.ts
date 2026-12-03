import { randomUUID } from 'node:crypto';
import type { LockableFolder } from './folder';
import { pause } from './nodeFolder';

const CLAIM = /^window-imports\.lock-(\d+)-[0-9a-f-]{36}$/;
const releasedClaims = new Map<string, LockableFolder>();

/** Ownership uses one machine's PID namespace. A reused PID delays takeover until that process exits. */
export function processIsGone(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function retryReleasedClaims(claims: string[]) {
  for (const claim of claims) {
    const folder = releasedClaims.get(claim);
    if (!folder) continue;
    try {
      folder.remove(claim);
      releasedClaims.delete(claim);
    } catch { /* A later call retries this removal. */ }
  }
}

function hasOtherClaim(folder: LockableFolder, claim: string): boolean {
  for (const other of folder.list()) {
    const owner = CLAIM.exec(other);
    if (!owner || other === claim || releasedClaims.has(other)) continue;
    if (!processIsGone(Number(owner[1]))) return true;
    try {
      folder.remove(other);
    } catch { /* The abandoned claim can be removed on a later attempt. */ }
  }
  return false;
}

export function withImportLock<T>(folder: LockableFolder, waits: number[], work: () => T): T {
  const pending = [...releasedClaims.keys()];
  retryReleasedClaims(pending);
  try {
    return claimAndRun(folder, waits, work);
  } finally {
    retryReleasedClaims(pending);
  }
}

function claimAndRun<T>(folder: LockableFolder, waits: number[], work: () => T): T {
  for (;;) {
    const claim = `window-imports.lock-${process.pid}-${randomUUID()}`;
    folder.createExclusive(claim);
    try {
      // A contender publishes its claim before looking for peers and holds it until publishing finishes.
      // If two attempts overlap, the later scan must see the other claim or that attempt has already released it.
      if (!hasOtherClaim(folder, claim)) return work();
    } finally {
      try {
        folder.remove(claim, true);
      } catch {
        // A cleanup failure must not change the result of a published write.
        releasedClaims.set(claim, folder);
      }
    }
    const delay = waits.shift();
    if (delay === undefined) throw new Error('Saved imports are in use');
    pause(delay);
  }
}
