import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { LogLater } from '../ports/qaLogs';
import { whoHasOpen } from './qaLogOfficeLock';
import { excelOwnerBytes, nativeOwnerBytes } from './qaLogOwnerBytes';
import { replaceFile } from './temporaryFile.mjs';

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

/** What is written before an owner file, so the next save can tell a leftover of ours from someone else's file. */
interface Intent {
  key: string;
  sidecar: string;
  bytesBase64: string;
  host: string;
  user: string;
  profile: string;
}

/** An owner file may be a few hundred bytes. Read no more than this of it. */
const MAX_OWNER_READ = 4096;
/** Excel owner files are used for these workbooks. Every other extension gets LibreOffice's lock file. */
const EXCEL_EXTENSIONS = ['.xlsx', '.xlsm'];

type Probe = { present: false } | { present: true; bytes?: Buffer };

const excelSidecarPath = (folder: string, file: string) => path.join(folder, `~$${file}`);
const nativeSidecarPath = (folder: string, file: string) => path.join(folder, `.~lock.${file}#`);

/** Read an owner file: absent, or present with its bytes (no bytes when it cannot be read, which still counts). */
function probe(sidecar: string): Probe {
  let fd: number | undefined;
  try {
    fd = fs.openSync(sidecar, 'r');
    const buffer = Buffer.alloc(MAX_OWNER_READ);
    return { present: true, bytes: buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)) };
  } catch (error) {
    if (isKind(error, 'ENOENT')) {
      expected(error, 'ENOENT');
      return { present: false };
    }
    noted(error, 'reading an owner file');
    return { present: true };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const isIntent = (value: unknown): value is Intent => {
  const record = value as Record<string, unknown> | null;
  const fields = ['key', 'sidecar', 'bytesBase64', 'host', 'user', 'profile'];
  return !!record && typeof record === 'object' && fields.every((field) => typeof record[field] === 'string');
};

export function editLocks(o: EditLockOptions): EditLocks {
  const claims = new Map<string, EditClaim>();
  const waiting: (() => void)[] = [];
  let stopped = false;

  const intentPath = (key: string) => path.join(o.intentDir, `${createHash('sha256').update(key).digest('hex')}.json`);

  function readIntent(key: string): Intent | undefined {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(intentPath(key), 'utf8'));
      return isIntent(parsed) && parsed.key === key ? parsed : undefined;
    } catch (error) {
      if (!isKind(error, 'ENOENT')) noted(error, 'reading an edit lock intent');
      return undefined;
    }
  }

  function removeIntent(key: string): void {
    try {
      fs.rmSync(intentPath(key), { force: true });
    } catch (error) {
      noted(error, 'removing an edit lock intent');
    }
  }

  const busy = (folder: string, file: string): EditLockResult => ({
    status: 'busy',
    by: whoHasOpen(folder, file) || undefined, // '' (no name) becomes undefined
  });

  /** An owner file of ours that a crash left: the intent says it is ours and its bytes are exactly the intent's. */
  function isOurLeftover(intent: Intent | undefined, sidecar: string, found: Probe): boolean {
    if (!intent || !found.present || !found.bytes) return false;
    const ours = intent.host === o.host && intent.user === o.user && intent.profile === o.profile;
    return ours && intent.sidecar === sidecar && found.bytes.equals(Buffer.from(intent.bytesBase64, 'base64'));
  }

  function register(key: string, sidecar: string, bytes: Buffer): EditLockResult {
    const claim: EditClaim = { workbook: key, sidecar, bytes };
    claims.set(key, claim);
    return { status: 'held', claim };
  }

  function writeIntent(intent: Intent): void {
    fs.mkdirSync(o.intentDir, { recursive: true });
    replaceFile(intentPath(intent.key), JSON.stringify(intent));
  }

  /** Stage the complete bytes beside the log, then hard-link them into place: the name never holds a partial file. */
  function publish(intent: Intent, bytes: Buffer): 'published' | 'taken' {
    try {
      replaceFile(intent.sidecar, bytes, { place: (from: string, to: string) => fs.linkSync(from, to) });
      return 'published';
    } catch (error) {
      removeIntent(intent.key);
      if (isKind(error, 'EEXIST')) {
        expected(error, 'EEXIST');
        return 'taken';
      }
      throw chained(`Could not write the owner file ${intent.sidecar}`, error);
    }
  }

  function ownerBytes(sidecarIsExcel: boolean): Buffer {
    if (sidecarIsExcel) return excelOwnerBytes(o.user);
    return nativeOwnerBytes({ user: o.user, host: o.host, at: (o.now ?? (() => new Date()))(), profileUrl: o.profile });
  }

  function acquire(folder: string, file: string): EditLockResult {
    // 1. One claim per workbook on this host (two deals can link one workbook); a stopped service admits none.
    const key = path.resolve(folder, file);
    if (stopped) return { status: 'busy', by: undefined };
    if (claims.has(key)) return { status: 'busy', by: o.user };
    // 2. Probe both owner files whatever the extension; anything that is not our own leftover is someone else's.
    const excel = excelSidecarPath(folder, file);
    const native = nativeSidecarPath(folder, file);
    const useExcel = EXCEL_EXTENSIONS.includes(path.extname(file).toLowerCase());
    const [ours, other] = useExcel ? [excel, native] : [native, excel];
    const found = probe(ours);
    if (probe(other).present) return busy(folder, file);
    if (found.present) {
      const intent = readIntent(key);
      if (!intent || !isOurLeftover(intent, ours, found)) return busy(folder, file);
      return register(key, ours, Buffer.from(intent.bytesBase64, 'base64')); // adopt it, no write
    }
    // 3. Record the intent first, then publish the owner file without ever replacing one.
    const bytes = ownerBytes(useExcel);
    const intent: Intent = {
      key,
      sidecar: ours,
      bytesBase64: bytes.toString('base64'),
      host: o.host,
      user: o.user,
      profile: o.profile,
    };
    writeIntent(intent);
    if (publish(intent, bytes) === 'taken') return busy(folder, file);
    // 4. Remember the claim.
    return register(key, ours, bytes);
  }

  /** Remove our owner file when its bytes are still exactly ours. Returns false when the intent must be kept. */
  function removeOwnerFile(claim: EditClaim): boolean {
    const found = probe(claim.sidecar);
    if (!found.present) return true;
    if (!found.bytes) {
      const unreadable = new Error(`The owner file ${claim.sidecar} could not be read, so it was left in place`);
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

  function release(claim: EditClaim): void {
    // Forget the claim first; the owner file and the intent follow, and nothing here throws.
    claims.delete(claim.workbook);
    try {
      if (removeOwnerFile(claim)) removeIntent(claim.workbook);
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

  return { acquire, release, active: (folder, file) => claims.get(path.resolve(folder, file)), stop };
}

type OwnerFiles = { ours: boolean; other: boolean };

/** Whether our owner file still holds exactly our bytes, and whether the other owner file is present. */
function ownerFiles(folder: string, file: string, claim: EditClaim): OwnerFiles {
  const excel = excelSidecarPath(folder, file);
  const other = claim.sidecar === excel ? nativeSidecarPath(folder, file) : excel;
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
