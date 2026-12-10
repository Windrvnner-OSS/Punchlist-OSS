import fs from 'node:fs';
import { noted, notedUnless } from '../ports/errorNotes';
import { cleanupPaths, overlapsCleanup } from './cleanupPaths';

/** Check each cleanup against the current shared-folder paths before touching it. */
export function documentWorkFiles(sharedPath: string) {
  const canClean = (candidate: string) => {
    try {
      return !overlapsCleanup(candidate, cleanupPaths(sharedPath));
    } catch (error) {
      noted(error, `checking whether document cleanup can remove ${candidate}`);
      return false;
    }
  };
  return {
    clearDirectory(directory: string | null) {
      if (!directory || !canClean(directory)) return null;
      fs.rmSync(directory, { recursive: true, force: true });
      return directory;
    },
    removeFile(file: string | null | undefined) {
      if (file && canClean(file)) fs.rmSync(file, { force: true });
    },
    removeInbox(inbox: string | null) {
      if (!inbox || !canClean(inbox)) return;
      try {
        fs.rmdirSync(inbox);
      } catch (error) {
        // Another deal may be using the inbox, or it may not have been made.
        notedUnless(error, 'removing the inbox folder', 'ENOENT', 'ENOTEMPTY');
      }
    },
  };
}
