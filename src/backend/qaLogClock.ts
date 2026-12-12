import fs from 'node:fs';
import { noted } from '../ports/errorNotes';
import { makeStagingFolder } from './temporaryFile.mjs';

export const RETAINED_EDIT_AGE = 60_000;

/**
 * Use the shared folder clock measured by an empty directory, not this PC's clock.
 */
export function folderNow(folder: string): number | null {
  let probe: string | undefined;
  try {
    probe = makeStagingFolder(folder);
    return fs.statSync(probe).ctimeMs;
  } catch (error) {
    noted(error, 'probing the folder clock');
    return null;
  } finally {
    // rmdir never removes a file or a directory that contains a peer's workbook.
    if (probe) {
      try {
        fs.rmdirSync(probe);
      } catch (error) {
        noted(error, 'removing an empty folder clock probe');
      }
    }
  }
}
