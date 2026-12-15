import fs from 'node:fs';
import path from 'node:path';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { LogLater } from '../ports/qaLogs';
import { nativeLockPath, officeOwnerPath, readLockFile, realLogPath, whoHasOpen } from './qaLogOfficeLock';
import { excelOwnerBytes, nativeOwnerBytes } from './qaLogOwnerBytes';
import { nativeLockFields, officeOwnerName } from './qaLogOwnerFile';
import { discardClaim, placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

/**
 * One lock file this host holds: where it is, the bytes it holds (written by us, or a leftover of ours) and the
 * identity (lstat) it had when we created or adopted it, so release can tell it from a replacement.
 */
export interface HeldLockFile {
  readonly path: string;
  readonly bytes: Buffer;
  readonly claim: fs.BigIntStats;
}
export interface EditClaim {
  readonly workbook: string;
  readonly files: readonly HeldLockFile[];
}
export type EditLockResult = { status: 'held'; claim: EditClaim } | { status: 'busy'; by?: string };
export interface EditLockOptions {
  user: string;
  host: string;
  profile: string;
  now?: () => Date;
}
export interface EditLocks {
  /** Take the lock for one write. 'busy' when anything else holds either lock file. */
  acquire(folder: string, file: string): EditLockResult;
  /** Give it up: remove each lock file that is still ours (the same ownership test LibreOffice uses). */
  release(claim: EditClaim): void;
  /** The claim this host holds on the workbook now, if any (a save checks it before it publishes). */
  active(folder: string, file: string): EditClaim | undefined;
  /** Stop admitting acquisitions and resolve once every held claim is released. */
  stop(): Promise<void>;
}

/** An owner file may be a few hundred bytes. Read no more than this of it. */
const MAX_OWNER_READ = 4096;
/**
 * Formats that also get the Office-style "~$<file>" owner file (isExcelFormat in LibreOffice's
 * svl/source/misc/msodocumentlockfile.cxx: XLSX and ODS; XLS, XLSM and CSV get the native lock only).
 */
const OFFICE_STYLE_EXTENSIONS = ['.xlsx', '.ods'];
/** LibreOffice's lock entry order (svl/source/misc/lockfilecommon.cxx): display name, user, host, time, profile URL. */
const USER_FIELD = 1;
const HOST_FIELD = 2;
const PROFILE_FIELD = 4;

/**
 * #2451: The key of a workbook on this host. Windows paths are case-insensitive, so the key is lower-cased there;
 * file operations still use the real path.
 */
export function workbookKey(folder: string, file: string, platform: string = process.platform): string {
  const resolved = realLogPath(folder, file);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isNativeLock = (lockPath: string) => path.basename(lockPath).startsWith('.~lock.');

/**
 * Whether `found` is owned by whoever wrote `ours`, by the test LibreOffice uses: for the native lock the user name,
 * host and profile URL equal and the time is not compared (documentlockfile.cxx RemoveFile, docfile.cxx own-lock
 * check); for the Office-style file the name inside equals (msodocumentlockfile.cxx RemoveFile).
 */
export function isOwnedBySame(lockPath: string, found: Buffer, ours: Buffer): boolean {
  if (!isNativeLock(lockPath)) {
    const name = officeOwnerName(found);
    return name !== null && name === officeOwnerName(ours);
  }
  const [theirs, mine] = [found, ours].map((bytes) => nativeLockFields(bytes.toString('utf8')));
  return [USER_FIELD, HOST_FIELD, PROFILE_FIELD].every((index) => theirs?.[index] === mine?.[index]);
}

const busyResult = (folder: string, file: string): EditLockResult => ({
  status: 'busy',
  by: whoHasOpen(folder, file) || undefined, // '' (no name) becomes undefined
});

/**
 * Stage the complete bytes beside the log, then place them without replacing anything (LibreOffice inserts its lock
 * with ReplaceExisting=false). A hard link first; on a share that cannot link (FAT, exFAT, some network shares)
 * `placeWithoutReplacing` falls back to an exclusive create.
 */
function publish(lockPath: string, bytes: Buffer): 'published' | 'taken' {
  const place = (from: string, to: string) =>
    placeWithoutReplacing(from, to, undefined, {
      cleanFailure: true,
      reportLinkFailure: (error: unknown) => noted(error, 'linking an owner file'),
    });
  try {
    replaceFile(lockPath, bytes, { place });
    return 'published';
  } catch (error) {
    if (isKind(error, 'EEXIST')) {
      expected(error, 'EEXIST');
      return 'taken';
    }
    throw chained(`Could not write the owner file ${lockPath}`, error);
  }
}

/** The lock files made by this call, so a refusal removes only those. */
type Taken = { file: HeldLockFile; created: boolean };

/**
 * Create the lock file, or adopt one already there that is our own leftover (a crash). Undefined: someone else's.
 * LibreOffice adopts only through the native lock's user, host and profile test (docfile.cxx) and never takes the
 * Office-style file by name alone, so that file is adopted only beside a native lock adopted in the same acquire.
 */
function takeLockFile(lockPath: string, bytes: Buffer, mayAdopt: boolean): Taken | undefined {
  if (publish(lockPath, bytes) === 'published') {
    return { file: { path: lockPath, bytes, claim: claimOf(lockPath) }, created: true };
  }
  const claim = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  const found = readLockFile(lockPath, MAX_OWNER_READ);
  if (!claim || !mayAdopt || !found || !isOwnedBySame(lockPath, found, bytes)) return undefined;
  return { file: { path: lockPath, bytes: found, claim }, created: false };
}

/** The identity of the lock file just placed. */
function claimOf(lockPath: string): fs.BigIntStats {
  return fs.lstatSync(lockPath, { bigint: true });
}

/**
 * #2451: Remove a lock file only while it is still the file we made or adopted and still ours. The file is moved
 * aside, checked there and deleted only when verified; a replacement that raced is put back (discardClaim).
 * A share that cannot identify files throws; the file stays and the next save adopts it as our leftover.
 */
function removeIfOurs(held: HeldLockFile): void {
  const stillOurs = (found: Buffer) => {
    const ours = isOwnedBySame(held.path, found, held.bytes);
    if (!ours) {
      noted(new Error(`The lock file ${held.path} is no longer ours, so it was left untouched`), 'releasing a lock');
    }
    return ours;
  };
  try {
    discardClaim(held.path, held.claim, stillOurs);
  } catch (error) {
    noted(error, 'removing our lock file');
  }
}

/**
 * Take the native lock for every format, plus the Office-style file for XLSX and ODS. A "~$" file present for any
 * other extension is Excel's own, so it is busy. If any step refuses, remove what this call created and report busy.
 */
function takeLockFiles(o: EditLockOptions, folder: string, file: string): HeldLockFile[] | undefined {
  const at = (o.now ?? (() => new Date()))();
  const wanted: [string, Buffer][] = [
    [nativeLockPath(folder, file), nativeOwnerBytes({ user: o.user, host: o.host, at, profileUrl: o.profile })],
  ];
  const officePath = officeOwnerPath(folder, file);
  const officeStyle = OFFICE_STYLE_EXTENSIONS.includes(path.extname(file).toLowerCase());
  if (officeStyle) wanted.push([officePath, excelOwnerBytes(o.user)]);
  const taken: Taken[] = [];
  const rollBack = () => {
    for (const item of taken) if (item.created) removeIfOurs(item.file);
  };
  try {
    for (const [lockPath, bytes] of wanted) {
      const nativeAdopted = taken.length > 0 && !taken[0].created;
      const next = takeLockFile(lockPath, bytes, isNativeLock(lockPath) || nativeAdopted);
      if (!next) break;
      taken.push(next);
    }
  } catch (error) {
    rollBack(); // a write that failed for another reason still leaves nothing of ours behind
    throw error;
  }
  const refused = taken.length < wanted.length || (!officeStyle && !!readLockFile(officePath, MAX_OWNER_READ));
  if (!refused) return taken.map((item) => item.file);
  rollBack();
  return undefined;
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
    const files = takeLockFiles(o, folder, file);
    if (!files) return busyResult(folder, file);
    const claim: EditClaim = { workbook: key, files };
    claims.set(key, claim);
    return { status: 'held', claim };
  }

  function release(claim: EditClaim): void {
    // Forget the claim first; the lock files follow, and nothing here throws.
    claims.delete(claim.workbook);
    for (const held of claim.files) {
      try {
        removeIfOurs(held);
      } catch (error) {
        noted(error, 'releasing an edit lock');
      }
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

/** The lock files of the claim that are present and still ours, and whether any of them is not. */
function ownFiles(claim?: EditClaim): { intact: string[]; lost: boolean } {
  const intact: string[] = [];
  for (const held of claim?.files ?? []) {
    const found = readLockFile(held.path, MAX_OWNER_READ);
    if (found && isOwnedBySame(held.path, found, held.bytes)) intact.push(held.path);
  }
  return { intact, lost: intact.length < (claim?.files.length ?? 0) };
}

/**
 * #2451: The reason a save must stop, or undefined when it may go on. Our own lock files are exempt by the ownership
 * test; any other lock file, or one of ours that was replaced or removed, is busy. The name comes from `whoHasOpen`,
 * which leaves out the lock files that are ours and intact.
 */
export function busyLogSave(
  folder: string, file: string, claim?: EditClaim,
): Extract<LogLater, { reason: 'busy' }> | undefined {
  const own = ownFiles(claim);
  const by = whoHasOpen(folder, file, own.intact);
  if (by === null && !own.lost) return undefined;
  return { status: 'later', reason: 'busy', ...(by ? { by } : {}) };
}
