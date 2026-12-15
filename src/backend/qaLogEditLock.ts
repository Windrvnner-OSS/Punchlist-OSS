import fs from 'node:fs';
import path from 'node:path';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { LogLater } from '../ports/qaLogs';
import { type Intent, readIntent, removeIntent, writeIntent } from './qaLogEditIntent';
import { nativeLockPath, officeOwnerPath, readLockFile, whoHasOpen } from './qaLogOfficeLock';
import { excelOwnerBytes, nativeOwnerBytes } from './qaLogOwnerBytes';
import { placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

export interface EditClaim {
  readonly workbook: string;
  readonly sidecar: string;
  readonly bytes: Buffer;
}
export type EditLockResult = { status: 'held'; claim: EditClaim } | { status: 'busy'; by?: string };
export interface EditLockOptions {
  intentDir: string;
  user: string;
  host: string;
  profile: string;
  now?: () => Date;
}
export interface EditLocks {
  /** Take the lock for one write. 'busy' when anything else holds either owner file. */
  acquire(folder: string, file: string): EditLockResult;
  /** Give it up: remove our owner file (only if its bytes are still exactly ours) and the intent record. */
  release(claim: EditClaim): void;
  /** The claim this host holds on the workbook now, if any (a save checks it before it publishes). */
  active(folder: string, file: string): EditClaim | undefined;
  /** Stop admitting acquisitions and resolve once every held claim is released. */
  stop(): Promise<void>;
}

/** An owner file may be a few hundred bytes. Read no more than this of it. */
const MAX_OWNER_READ = 4096;
/** Excel owner files are used for these workbooks. Every other extension gets LibreOffice's lock file. */
const EXCEL_EXTENSIONS = ['.xlsx', '.xlsm'];

/** Absent, or present with its bytes (no bytes when it cannot be read, which still counts as present). */
type Probe = { present: false } | { present: true; bytes: Buffer };

/**
 * #2451: The key of a workbook on this host. Windows paths are case-insensitive, so the key is lower-cased there;
 * file operations still use the real path.
 */
export function workbookKey(folder: string, file: string, platform: string = process.platform): string {
  const resolved = path.resolve(folder, file);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function probe(sidecar: string): Probe {
  const bytes = readLockFile(sidecar, MAX_OWNER_READ);
  return bytes ? { present: true, bytes } : { present: false };
}

const busyResult = (folder: string, file: string): EditLockResult => ({
  status: 'busy',
  by: whoHasOpen(folder, file) || undefined, // '' (no name) becomes undefined
});

/** An owner file of ours that a crash left: the intent says it is ours and its bytes are exactly the intent's. */
function isOurLeftover(o: EditLockOptions, intent: Intent | undefined, sidecar: string, found: Probe): boolean {
  if (!intent || !found.present) return false;
  const ours = intent.host === o.host && intent.user === o.user && intent.profile === o.profile;
  return ours && intent.sidecar === sidecar && found.bytes.equals(Buffer.from(intent.bytesBase64, 'base64'));
}

/**
 * Stage the complete bytes beside the log, then place them without replacing anything. A hard link first; on a share
 * that cannot link (FAT, exFAT, some network shares) `placeWithoutReplacing` falls back to an exclusive create.
 */
function publish(o: EditLockOptions, intent: Intent, bytes: Buffer): 'published' | 'taken' {
  const place = (from: string, to: string) =>
    placeWithoutReplacing(from, to, undefined, {
      cleanFailure: true,
      reportLinkFailure: (error: unknown) => noted(error, 'linking an owner file'),
    });
  try {
    replaceFile(intent.sidecar, bytes, { place });
    return 'published';
  } catch (error) {
    removeIntent(o.intentDir, intent.key);
    if (isKind(error, 'EEXIST')) {
      expected(error, 'EEXIST');
      return 'taken';
    }
    throw chained(`Could not write the owner file ${intent.sidecar}`, error);
  }
}

function ownerBytes(o: EditLockOptions, sidecarIsExcel: boolean): Buffer {
  if (sidecarIsExcel) return excelOwnerBytes(o.user);
  return nativeOwnerBytes({ user: o.user, host: o.host, at: (o.now ?? (() => new Date()))(), profileUrl: o.profile });
}

/** Record the intent first, then publish the owner file without ever replacing one. */
function writeOwnerFile(o: EditLockOptions, key: string, sidecar: string, isExcel: boolean): Buffer | 'taken' {
  const bytes = ownerBytes(o, isExcel);
  const intent: Intent = {
    key,
    sidecar,
    bytesBase64: bytes.toString('base64'),
    host: o.host,
    user: o.user,
    profile: o.profile,
  };
  writeIntent(o.intentDir, intent);
  return publish(o, intent, bytes) === 'taken' ? 'taken' : bytes;
}

/**
 * Probe both owner files whatever the extension; anything that is not our own leftover is someone else's.
 * Returns the bytes of the owner file now at `sidecar` (adopted or written), or undefined when it is busy.
 */
function takeOwnerFile(o: EditLockOptions, folder: string, file: string, key: string): [string, Buffer] | undefined {
  const excel = officeOwnerPath(folder, file);
  const native = nativeLockPath(folder, file);
  const useExcel = EXCEL_EXTENSIONS.includes(path.extname(file).toLowerCase());
  const [ours, other] = useExcel ? [excel, native] : [native, excel];
  const found = probe(ours);
  if (probe(other).present) return undefined;
  if (found.present) {
    const intent = readIntent(o.intentDir, key);
    if (!isOurLeftover(o, intent, ours, found) || !intent) return undefined;
    return [ours, Buffer.from(intent.bytesBase64, 'base64')]; // adopt it, no write
  }
  const written = writeOwnerFile(o, key, ours, useExcel);
  return written === 'taken' ? undefined : [ours, written];
}

/** Remove our owner file when its bytes are still exactly ours. Returns false when the intent must be kept. */
function removeOwnerFile(claim: EditClaim): boolean {
  const found = probe(claim.sidecar);
  if (!found.present) return true;
  if (found.bytes.length === 0) {
    const unreadable = new Error(`The owner file ${claim.sidecar} is empty or could not be read, so it was left`);
    noted(unreadable, 'releasing a lock');
    return false;
  }
  if (!found.bytes.equals(claim.bytes)) {
    const changed = new Error(`The owner file ${claim.sidecar} is no longer ours, so it was left untouched`);
    noted(changed, 'releasing a lock');
    return true;
  }
  try {
    fs.unlinkSync(claim.sidecar);
    return true;
  } catch (error) {
    if (isKind(error, 'ENOENT')) {
      expected(error, 'ENOENT');
      return true;
    }
    noted(error, 'removing our owner file');
    return false; // keep the intent so the next save recognizes the leftover
  }
}

export function editLocks(o: EditLockOptions): EditLocks {
  const claims = new Map<string, EditClaim>();
  const waiting: (() => void)[] = [];
  let stopped = false;

  function acquire(folder: string, file: string): EditLockResult {
    // One claim per workbook on this host (two deals can link one workbook); a stopped service admits none.
    const key = workbookKey(folder, file);
    if (stopped) return { status: 'busy', by: undefined };
    if (claims.has(key)) return { status: 'busy', by: o.user };
    const taken = takeOwnerFile(o, folder, file, key);
    if (!taken) return busyResult(folder, file);
    const claim: EditClaim = { workbook: key, sidecar: taken[0], bytes: taken[1] };
    claims.set(key, claim);
    return { status: 'held', claim };
  }

  function release(claim: EditClaim): void {
    // Forget the claim first; the owner file and the intent follow, and nothing here throws.
    claims.delete(claim.workbook);
    try {
      if (removeOwnerFile(claim)) removeIntent(o.intentDir, claim.workbook);
    } catch (error) {
      noted(error, 'releasing an edit lock');
    }
    if (claims.size === 0) for (const resolve of waiting.splice(0)) resolve();
  }

  function stop(): Promise<void> {
    stopped = true;
    if (claims.size === 0) return Promise.resolve();
    return new Promise((resolve) => waiting.push(resolve));
  }

  return { acquire, release, active: (folder, file) => claims.get(workbookKey(folder, file)), stop };
}

type OwnerFiles = { ours: boolean; other: boolean };

/** Whether our owner file still holds exactly our bytes, and whether the other owner file is present. */
function ownerFiles(folder: string, file: string, claim: EditClaim): OwnerFiles {
  const excel = officeOwnerPath(folder, file);
  const other = claim.sidecar === excel ? nativeLockPath(folder, file) : excel;
  const mine = probe(claim.sidecar);
  return { ours: mine.present && !!mine.bytes?.equals(claim.bytes), other: probe(other).present };
}

/**
 * #2451: The reason a save must stop, or undefined when it may go on. With no claim any owner file is busy.
 * With a claim the other owner file must be absent and ours must still hold exactly the bytes we wrote.
 * The name comes from `whoHasOpen`, which leaves out our own owner file while it is intact.
 */
export function busyLogSave(
  folder: string, file: string, claim?: EditClaim,
): Extract<LogLater, { reason: 'busy' }> | undefined {
  const found = claim && ownerFiles(folder, file, claim);
  if (found?.ours && !found.other) return undefined;
  const by = whoHasOpen(folder, file, found?.ours ? claim?.sidecar : undefined);
  if (!claim && by === null) return undefined;
  return { status: 'later', reason: 'busy', ...(by ? { by } : {}) };
}
