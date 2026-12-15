import fs from 'node:fs';
import path from 'node:path';
import { expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { nativeLockName, officeOwnerName, safeName } from './qaLogOwnerFile';

/**
 * The workbook's real path: LibreOffice resolves symlinks before it names the lock files (ResolveLinks in
 * svl/source/misc/lockfilecommon.cxx), so the lock sits beside the real file. A path that does not exist stays as given.
 */
export function realLogPath(folder: string, file: string): string {
  const given = path.resolve(folder, file);
  try {
    return fs.realpathSync(given);
  } catch (e) {
    if (!isKind(e, 'ENOENT')) throw e;
    expected(e, 'ENOENT');
    return given;
  }
}

const besideLog = (folder: string, file: string, name: (base: string) => string) => {
  const real = realLogPath(folder, file);
  return path.join(path.dirname(real), name(path.basename(real)));
};
/** The Office owner file "~$<file>" beside a log. */
export const officeOwnerPath = (folder: string, file: string) => besideLog(folder, file, (base) => `~$${base}`);
/** LibreOffice's lock file ".~lock.<file>#" beside a log. */
export const nativeLockPath = (folder: string, file: string) => besideLog(folder, file, (base) => `.~lock.${base}#`);

/**
 * Read the start of a lock file: null when it is absent, else its bytes (at most `limit`). A lock file we may not
 * read still says the log is open, so it reads as no bytes.
 */
export function readLockFile(lockFile: string, limit = 1024): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockFile, 'r');
    const bytes = Buffer.alloc(limit);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0));
  } catch (e) {
    if (isKind(e, 'ENOENT')) {
      expected(e, 'ENOENT');
      return null;
    }
    noted(e, 'reading a lock file');
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Return null if there is no lock, or an empty name if the lock cannot identify who opened the log.
 * The Office owner file "~$<file>" is decoded by `officeOwnerName`, LibreOffice's ".~lock.<file>#" by `nativeLockName`.
 * Only read the start of either file. `ignore` names the lock files that are ours and so are not someone else's.
 */
export function whoHasOpen(folder: string, file: string, ignore: readonly string[] = []): string | null {
  const excel = officeOwnerPath(folder, file);
  const office = nativeLockPath(folder, file);
  const owner = ignore.includes(excel) ? null : readLockFile(excel); // `ignore`: the owner file this app wrote itself
  if (owner) return safeName(officeOwnerName(owner) ?? '');
  const native = ignore.includes(office) ? null : readLockFile(office);
  if (native) return nativeLockName(native.toString('utf8'));
  return null;
}
