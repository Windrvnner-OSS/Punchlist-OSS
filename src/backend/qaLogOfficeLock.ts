import fs from 'node:fs';
import path from 'node:path';
import { expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { nativeLockName, officeOwnerName, safeName } from './qaLogOwnerFile';

/**
 * Return null if there is no lock, or an empty name if the lock cannot identify who opened the log.
 * The Office owner file "~$<file>" is decoded by `officeOwnerName`, LibreOffice's ".~lock.<file>#" by `nativeLockName`.
 * Only read the start of either file. `ignore` names an owner file that is ours and so is not someone else's.
 */
export function whoHasOpen(folder: string, file: string, ignore?: string): string | null {
  const excel = path.join(folder, `~$${file}`);
  const office = path.join(folder, `.~lock.${file}#`);
  const read = (f: string) => {
    let fd: number | undefined;
    try {
      fd = fs.openSync(f, 'r');
      const bytes = Buffer.alloc(1024);
      return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0));
    } catch (e) {
      if (isKind(e, 'ENOENT')) {
        expected(e, 'ENOENT');
        return null;
      }
      noted(e, 'reading a lock file');
      return Buffer.alloc(0); // a lock file we may not read still says it is open
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
  const owner = excel === ignore ? null : read(excel); // `ignore`: the owner file this app wrote itself
  if (owner) return safeName(officeOwnerName(owner) ?? '');
  const native = office === ignore ? null : read(office);
  if (native) return nativeLockName(native.toString('utf8'));
  return null;
}
