import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { hostPathCaseKey } from './hostPath';
import type { LogLater } from '../ports/qaLogs';
import { nativeLockPath, officeOwnerPath, readLockFile, realLogPath } from './qaLogOfficeLock';
import { excelOwnerBytes, nativeOwnerBytes } from './qaLogOwnerBytes';
import { nativeLockFields, nativeLockName, officeOwnerName, safeName } from './qaLogOwnerFile';
import { discardClaim, fileClaimAt, placeWithoutReplacing, replaceFile } from './temporaryFile.mjs';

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
 * #2451: Whether a different file now sits at the name of a lock file we hold. A share that cannot identify files
 * answers 'unknown', which is "cannot tell", never "replaced": the bytes comparison then decides.
 */
function replacedFile(lockPath: string, held: HeldLockFile): boolean {
  return fileClaimAt(lockPath, held.claim) === 'other';
}

/**
 * #2451: The one test of whether the lock file at `lockPath`, holding `found`, is ours.
 * - A file we hold (`claimed` is the HeldLockFile): it is still the very file we made or adopted (its lstat identity)
 *   and holds the same bytes. A file put in its place, even one naming our user, is someone else's.
 * - A leftover with no holder (`claimed` is the bytes we would write): LibreOffice's test, the native lock's user,
 *   host and profile URL equal, the time not compared (docfile.cxx own-lock check, documentlockfile.cxx RemoveFile);
 *   for the Office-style file the name inside equals (msodocumentlockfile.cxx RemoveFile).
 * An empty or missing field never matches.
 */
export function isOwnLock(lockPath: string, found: Buffer, claimed: HeldLockFile | Buffer): boolean {
  if (!Buffer.isBuffer(claimed)) {
    return claimed.bytes.length > 0 && found.equals(claimed.bytes) && !replacedFile(lockPath, claimed);
  }
  if (!isNativeLock(lockPath)) {
    const name = officeOwnerName(found);
    return !!name && name === officeOwnerName(claimed);
  }
  const [theirs, mine] = [found, claimed].map((bytes) => nativeLockFields(bytes.toString('utf8')));
  if (theirs.length < NATIVE_FIELD_COUNT || mine.length < NATIVE_FIELD_COUNT) return false;
  return [USER_FIELD, HOST_FIELD, PROFILE_FIELD].every((index) => !!mine[index] && theirs[index] === mine[index]);
}

/**
 * #2451: The claims this process holds, by workbook key. A holder does not ask "who has this open" about its own lock
 * (LibreOffice keeps that as holder state, m_bLocked in sfx2/source/doc/docfile.cxx).
 */
const heldClaims = new Map<string, EditClaim>();

/** The claim this process holds on the workbook now, whichever service took it. */
export function heldClaimFor(folder: string, file: string): EditClaim | undefined {
  return heldClaims.get(workbookKey(folder, file));
}

/** Whether the lock file at `lockPath` is one the claim holds, still intact. */
function heldIntact(lockPath: string, claim?: EditClaim): boolean {
  const held = claim?.files.find((file) => file.path === lockPath);
  const found = held && readLockFile(lockPath, MAX_OWNER_READ);
  return !!held && !!found && isOwnLock(lockPath, found, held);
}

/**
 * Return null if no one else has the log open, or an empty name if a lock cannot identify who opened it.
 * The Office owner file "~$<file>" is decoded by `officeOwnerName`, LibreOffice's ".~lock.<file>#" by `nativeLockName`.
 * Only read the start of either file. A lock file this process holds is skipped while it is intact; any other is
 * reported, so a foreign file beside ours is never hidden.
 */
export function whoHasOpen(folder: string, file: string): string | null {
  const claim = heldClaimFor(folder, file);
  const excel = officeOwnerPath(folder, file);
  const owner = heldIntact(excel, claim) ? null : readLockFile(excel);
  if (owner) return safeName(officeOwnerName(owner) ?? '');
  const office = nativeLockPath(folder, file);
  const native = heldIntact(office, claim) ? null : readLockFile(office);
  if (native) return nativeLockName(native.toString('utf8'));
  return null;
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
  if (!claim || !mayAdopt || !found || !isOwnLock(lockPath, found, bytes)) return undefined;
  return { file: { path: lockPath, bytes: found, claim }, created: false };
}

/** The identity of the lock file just placed. */
function claimOf(lockPath: string): fs.BigIntStats {
  return fs.lstatSync(lockPath, { bigint: true });
}

/**
 * #2451: Remove a lock file only while it is still the file we made or adopted and still ours. The file is moved
 * aside, checked there and deleted only when verified; a replacement that raced is put back (discardClaim).
 */
function removeIfOurs(held: HeldLockFile): void {
  if (fileClaimAt(held.path, held.claim) === 'unknown') {
    removeUnidentified(held);
    return;
  }
  const stillOurs = (found: Buffer, at: string) => {
    const ours = isOwnLock(at, found, held);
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
 * #2451: Release on a share that cannot identify files: no move-aside check is possible, so the file is removed
 * directly when its bytes are still the ones we wrote, and left untouched otherwise.
 */
function removeUnidentified(held: HeldLockFile): void {
  try {
    const found = readLockFile(held.path, MAX_OWNER_READ);
    if (!found) return;
    if (isOwnLock(held.path, found, held)) {
      fs.unlinkSync(held.path);
      return;
    }
    noted(new Error(`The lock file ${held.path} is no longer ours, so it was left untouched`), 'releasing a lock');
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
    heldClaims.set(key, claim);
    return { status: 'held', claim };
  }

  function release(claim: EditClaim): void {
    // Forget the claim first; the lock files follow, and nothing here throws.
    claims.delete(claim.workbook);
    if (heldClaims.get(claim.workbook) === claim) heldClaims.delete(claim.workbook);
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

/**
 * #2451: The reason a save must stop, or undefined when it may go on. Our own lock files are exempt by `isOwnLock`;
 * any other lock file, or one of ours that was replaced or removed, is busy. The name comes from `whoHasOpen`,
 * which leaves out the lock files that are ours and intact.
 */
export function busyLogSave(
  folder: string, file: string, claim?: EditClaim,
): Extract<LogLater, { reason: 'busy' }> | undefined {
  const lost = !!claim?.files.some((held) => !heldIntact(held.path, claim));
  const by = whoHasOpen(folder, file);
  if (by === null && !lost) return undefined;
  return { status: 'later', reason: 'busy', ...(by ? { by } : {}) };
}
