import fs from 'node:fs';
import { expected, isKind } from '../domain/errors';
import { notedUnless } from '../ports/errorNotes';

/**
 * #2451: Whether another program holds the workbook open so that it may not be written, found as a second Excel
 * finds it: open the workbook for writing and close it at once, writing nothing (LibreOffice's save-time check in
 * sfx2/source/doc/docfile.cxx does the same). Only a sharing violation counts: libuv (src/win/error.c) reports
 * ERROR_SHARING_VIOLATION as EBUSY. A missing workbook is free, and any other refusal (EPERM or EACCES for a
 * read-only attribute or a deny-write ACL) is not "in use": the save goes on and meets it itself, as it did before.
 * Only the write paths call this; read, refresh and status never do.
 */
export function inUseByAnotherProgram(workbook: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(workbook, 'r+');
  } catch (error) {
    if (isKind(error, 'EBUSY')) {
      expected(error, 'EBUSY');
      return true;
    }
    notedUnless(error, `opening ${workbook} to see whether another program holds it`, 'ENOENT');
    return false;
  }
  fs.closeSync(fd);
  return false;
}
