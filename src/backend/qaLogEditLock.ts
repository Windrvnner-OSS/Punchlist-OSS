import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { hostPathCaseKey } from './hostPath';
import { inUseByAnotherProgram } from './qaLogInUse';
import type { LogLater } from '../ports/qaLogs';
import { nativeLockPath, officeOwnerPath, readLockFile, realLogPath } from './qaLogOfficeLock';
import { excelOwnerBytes, nativeOwnerBytes } from './qaLogOwnerBytes';
import { nativeLockFields, nativeLockName, officeOwnerName, safeName } from './qaLogOwnerFile';
import { placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

/**
 * #2451: The lock files one write holds, native first: those it created and those of ours it adopted (a crash
 * leftover), so release removes them and a save notices one that vanished.
 */
export interface EditClaim {
  readonly workbook: string;
  readonly files: readonly string[];
}
export type EditLockResult = { status: 'held'; claim: EditClaim } | { status: 'busy'; by?: string };
/** #2451: Who this install is in a lock file: LibreOffice's user name, host and profile URL. */
export interface LockIdentity {
  user: string;
  host: string;
  profile: string;
}
export interface EditLockOptions extends LockIdentity {
  now?: () => Date;
}
export interface EditLocks {
  /** The identity the lock files of this service name. */
  readonly identity: LockIdentity;
  /** Take the lock for one write. 'busy' when anything else holds either lock file. */
  acquire(folder: string, file: string): EditLockResult;
  /** Give it up: remove each lock file of the claim that is still ours by `ownLock`. */
  release(claim: EditClaim): void;
  /** Stop admitting acquisitions and resolve once every held claim is released. */
  stop(): Promise<void>;
}

/**
 * #2451: This install's lock identity: the system user, the host name and, as LibreOffice's user-installation URL,
 * the file URL of the app's real local folder, keyed by the case rule of installIdentity (src/host/ownership.ts) so an
 * alias of one install is still that install.
 */
export function editLockIdentity(localPath: string, platform: NodeJS.Platform = process.platform): EditLockOptions {
  const profile = hostPathCaseKey(pathToFileURL(fs.realpathSync(localPath)).href, platform);
  return { user: os.userInfo().username, host: os.hostname(), profile };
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

/** The fields LibreOffice writes in a native lock: display name, user, host, time, profile URL. */
const NATIVE_FIELD_COUNT = 5;

/**
 * #2451: The one test of whether the lock file at `lockPath`, holding `bytes`, is ours. LibreOffice's tests:
 * - the native lock: its user, host and profile URL equal ours, the time not compared (docfile.cxx own-lock check,
 *   documentlockfile.cxx RemoveFile);
 * - the Office-style owner file, for XLSX and ODS only: the name inside equals ours (msodocumentlockfile.cxx
 *   RemoveFile, which compares the name alone).
 * An empty or missing field never matches. With no identity nothing is ours.
 */
export function ownLock(identity: LockIdentity | undefined, lockPath: string, bytes: Buffer): boolean {
  if (!identity) return false;
  if (!isNativeLock(lockPath)) return ownOfficeOwner(identity.user, lockPath, bytes);
  const fields = nativeLockFields(bytes.toString('utf8'));
  if (fields.length < NATIVE_FIELD_COUNT) return false;
  const wanted: [number, string][] = [[USER_FIELD, identity.user], [HOST_FIELD, identity.host],
    [PROFILE_FIELD, identity.profile]];
  return wanted.every(([index, value]) => !!value && fields[index] === value);
}

/** Whether the owner file "~$<file>" names `user`; only XLSX and ODS get one of ours. */
function ownOfficeOwner(user: string, lockPath: string, bytes: Buffer): boolean {
  const workbook = path.basename(lockPath).slice('~$'.length);
  if (!OFFICE_STYLE_EXTENSIONS.includes(path.extname(workbook).toLowerCase())) return false;
  const name = officeOwnerName(bytes);
  return !!name && name === officeOwnerName(excelOwnerBytes(user));
}

/** The start of the lock file at `lockPath` when it is there and not ours, else null. */
function foreignLock(identity: LockIdentity | undefined, lockPath: string): Buffer | null {
  const found = readLockFile(lockPath, MAX_OWNER_READ);
  return found && !ownLock(identity, lockPath, found) ? found : null;
}

/**
 * Return null if no one else has the log open, or an empty name if a lock cannot identify who opened it.
 * The Office owner file "~$<file>" is decoded by `officeOwnerName`, LibreOffice's ".~lock.<file>#" by `nativeLockName`.
 * Only read the start of either file. A lock file that is ours by `ownLock` is skipped; with no identity none is.
 */
export function whoHasOpen(folder: string, file: string, identity?: LockIdentity): string | null {
  const owner = foreignLock(identity, officeOwnerPath(folder, file));
  if (owner) return safeName(officeOwnerName(owner) ?? '');
  const native = foreignLock(identity, nativeLockPath(folder, file));
  if (native) return nativeLockName(native.toString('utf8'));
  return null;
}

const busyResult = (identity: LockIdentity, folder: string, file: string): EditLockResult => ({
  status: 'busy',
  by: whoHasOpen(folder, file, identity) || undefined, // '' (no name) becomes undefined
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

/** A lock file taken by this call, and whether this call created it, so a refusal removes only those. */
type Taken = { path: string; created: boolean };

/**
 * Create the lock file, or adopt one already there that is ours by `ownLock` (a crash leftover, as LibreOffice
 * adopts its own lock). Undefined: someone else's.
 */
function takeLockFile(identity: LockIdentity, lockPath: string, bytes: Buffer): Taken | undefined {
  if (publish(lockPath, bytes) === 'published') return { path: lockPath, created: true };
  const found = readLockFile(lockPath, MAX_OWNER_READ);
  return found && ownLock(identity, lockPath, found) ? { path: lockPath, created: false } : undefined;
}

/**
 * #2451: Remove a lock file when it is ours by what it says, as LibreOffice's RemoveFile: read, test, unlink. Like
 * LibreOffice's, this is not atomic. Any other file is left and noted; nothing here throws.
 */
function removeIfOurs(identity: LockIdentity, lockPath: string): void {
  try {
    const found = readLockFile(lockPath, MAX_OWNER_READ);
    if (!found) return;
    if (ownLock(identity, lockPath, found)) {
      fs.unlinkSync(lockPath);
      return;
    }
    noted(new Error(`The lock file ${lockPath} is not ours, so it was left untouched`), 'releasing a lock');
  } catch (error) {
    noted(error, 'removing our lock file');
  }
}

/**
 * #2451: Refuse a lock file that `ownLock` would not take as ours when it reads it back (an empty user or host, or a
 * profile URL past the read cap): written, it would leave a lock that even this install calls someone else's.
 */
function mustReadAsOurs(identity: LockIdentity, lockPath: string, bytes: Buffer): void {
  if (ownLock(identity, lockPath, bytes.subarray(0, MAX_OWNER_READ))) return;
  const profile = `a profile URL of ${identity.profile.length} characters`;
  const fields = `user "${identity.user}", host "${identity.host}", ${profile}`;
  const why = new Error(`The lock file would not read back as ours (${fields})`);
  throw chained(`Could not take the edit lock on ${lockPath}`, why);
}

/**
 * Take the native lock for every format, plus the Office-style file for XLSX and ODS. A "~$" file present for any
 * other extension is Excel's own, so it is busy. If any step refuses, remove what this call created and report busy.
 * A lock file that would not read back as ours is never written: the acquire throws and creates nothing.
 */
function takeLockFiles(o: EditLockOptions, folder: string, file: string): string[] | undefined {
  const at = (o.now ?? (() => new Date()))();
  const wanted: [string, Buffer][] = [
    [nativeLockPath(folder, file), nativeOwnerBytes({ user: o.user, host: o.host, at, profileUrl: o.profile })],
  ];
  const officePath = officeOwnerPath(folder, file);
  const officeStyle = OFFICE_STYLE_EXTENSIONS.includes(path.extname(file).toLowerCase());
  if (officeStyle) wanted.push([officePath, excelOwnerBytes(o.user)]);
  for (const [lockPath, bytes] of wanted) mustReadAsOurs(o, lockPath, bytes);
  const taken: Taken[] = [];
  const rollBack = () => {
    for (const item of taken) if (item.created) removeIfOurs(o, item.path);
  };
  try {
    for (const [lockPath, bytes] of wanted) {
      const next = takeLockFile(o, lockPath, bytes);
      if (!next) break;
      taken.push(next);
    }
  } catch (error) {
    rollBack(); // a write that failed for another reason still leaves nothing of ours behind
    throw error;
  }
  const refused = taken.length < wanted.length || (!officeStyle && !!readLockFile(officePath, MAX_OWNER_READ));
  if (!refused) return taken.map((item) => item.path);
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
    if (!files) return busyResult(o, folder, file);
    const claim: EditClaim = { workbook: key, files };
    claims.set(key, claim);
    return { status: 'held', claim };
  }

  function release(claim: EditClaim): void {
    // Forget the claim first; the lock files follow, and nothing here throws.
    claims.delete(claim.workbook);
    for (const lockPath of claim.files) removeIfOurs(o, lockPath);
    if (claims.size === 0) for (const resolve of waiting.splice(0)) resolve();
  }

  function stop(): Promise<void> {
    stopped = true;
    if (claims.size === 0) return Promise.resolve();
    return new Promise((resolve) => waiting.push(resolve));
  }

  const identity: LockIdentity = { user: o.user, host: o.host, profile: o.profile };
  return { identity, acquire, release, stop };
}

/**
 * #2451: Whether a lock file this claim holds is gone or no longer ours. Stricter than LibreOffice, which never
 * re-reads a lock it holds: a save whose lock was taken from it stops as busy rather than write. The re-check lives
 * here alone, so dropping this helper is the way back to LibreOffice's holder rule.
 */
function lostOwnLock(identity: LockIdentity | undefined, claim: EditClaim | undefined): boolean {
  return !!claim?.files.some((lockPath) => {
    const found = readLockFile(lockPath, MAX_OWNER_READ);
    return !found || !ownLock(identity, lockPath, found);
  });
}

/**
 * #2451: The reason a save must stop, or undefined when it may go on. A lock file that is ours by `ownLock` is
 * exempt; any other is busy, and so is a lock file of the claim that is gone or no longer ours (`lostOwnLock`), and
 * a workbook another program holds open (`inUseByAnotherProgram`). Only the write paths call this.
 */
export function busyLogSave(
  folder: string, file: string, identity?: LockIdentity, claim?: EditClaim,
): Extract<LogLater, { reason: 'busy' }> | undefined {
  const lost = lostOwnLock(identity, claim);
  const by = whoHasOpen(folder, file, identity);
  if (by === null && !lost && !inUseByAnotherProgram(path.join(folder, file))) return undefined;
  return { status: 'later', reason: 'busy', ...(by ? { by } : {}) };
}
