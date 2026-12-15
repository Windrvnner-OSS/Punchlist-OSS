import fs from 'node:fs';
import { isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';

/**
 * #2451: _O_TEMPORARY. libuv maps UV_FS_O_TEMPORARY, this value on Windows (include/uv/win.h), to
 * FILE_FLAG_DELETE_ON_CLOSE (src/win/fs.c), so the OS removes the file once its last descriptor closes, when the
 * app dies too. Node 22 does not export the constant and passes a numeric flag through unchanged. On Linux 0x40 is
 * O_CREAT, so the flag is used on Windows only.
 */
const WINDOWS_DELETE_ON_CLOSE = 0x40;
const { O_RDWR, O_CREAT, O_EXCL } = fs.constants;

/** #2451: Whether lock files on `platform` are created with delete-on-close and held open until release. */
export const holdsLockFilesOpen = (platform: NodeJS.Platform) => platform === 'win32';

/**
 * #2451: Create `lockPath` new (CREATE_NEW: nothing is replaced) with delete-on-close, write `bytes` through the
 * descriptor, flush, and return the descriptor, held until release. No hard link and no second open, either of which
 * could leave the flag on another file. 'taken' when the name is still there although the create was refused with
 * EPERM or EACCES: a released lock file pending deletion while a scanner or indexer has it open, which the caller
 * reads as a short busy. An existing name throws EEXIST. A failed write closes the descriptor, which removes the
 * file, and throws its error.
 */
export function createHeldLockFile(lockPath: string, bytes: Buffer): number | 'taken' {
  let fd: number;
  try {
    fd = fs.openSync(lockPath, O_RDWR | O_CREAT | O_EXCL | WINDOWS_DELETE_ON_CLOSE);
  } catch (error) {
    if (!isKind(error, 'EPERM', 'EACCES') || !nameStillThere(lockPath)) throw error;
    noted(error, `creating ${lockPath}, whose name is still pending deletion`);
    return 'taken';
  }
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    return fd;
  } catch (error) {
    closeHeldLockFile(fd, lockPath);
    throw error;
  }
}

/** Whether `lockPath` is listed. A file pending deletion may refuse even lstat; only ENOENT says it is gone. */
function nameStillThere(lockPath: string): boolean {
  try {
    return !!fs.lstatSync(lockPath, { throwIfNoEntry: false });
  } catch (error) {
    noted(error, `looking for ${lockPath}`);
    return true;
  }
}

/** #2451: Close a held lock file's descriptor; on Windows the OS then removes the file. Nothing here throws. */
export function closeHeldLockFile(fd: number, lockPath: string): void {
  try {
    fs.closeSync(fd);
  } catch (error) {
    noted(error, `closing the lock file ${lockPath}`);
  }
}
