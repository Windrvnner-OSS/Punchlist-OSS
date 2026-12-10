import fs from 'node:fs';
import path from 'node:path';
import { notedUnless } from '../ports/errorNotes';
import { isClaimRecoveryFolder } from './temporaryFile.mjs';

export const movedWorkbooksIn = (archive: string): string => path.join(archive, 'Moved workbooks');

function recoveryEntries(folder: string): fs.Dirent[] {
  try {
    if (!fs.lstatSync(folder).isDirectory()) return [];
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    notedUnless(error, `listing the moved Q&A workbooks at ${folder}`, 'ENOENT');
    return [];
  }
}

/** #278: Only the private slots created for recovered originals feed back into retained-edit replay. */
export function recoveredWorkbookNames(folder: string, archive: string, prefix: string): string[] {
  const recovery = movedWorkbooksIn(path.join(folder, archive));
  const names: string[] = [];
  for (const slot of recoveryEntries(recovery)) {
    if (!slot.isDirectory() || !isClaimRecoveryFolder(slot.name)) continue;
    const directory = path.join(recovery, slot.name);
    for (const entry of recoveryEntries(directory)) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      names.push(path.relative(folder, path.join(directory, entry.name)));
    }
  }
  return names;
}
