import fs from 'node:fs';
import path from 'node:path';
import { expected } from '../domain/errors';

/** "Old drafts" and bare "History" are not archive names. Archive and Superseded may have a suffix. */
const ARCHIVE = new RegExp(
  '^(?:\\d+[\\s._-]*)?(?:(?:archived?|superseded)(?:\\s.*)?|old(?: versions?)?'
    + '|prior versions?|previous versions?|version history)$', 'i',
);

export function archiveNames(folder: string): string[] {
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && ARCHIVE.test(entry.name.trim()))
    .map((entry) => entry.name).sort();
}

// A plain Archive wins when multiple team folders have archive names. A bare History is not an archive.
export function archiveIn(folder: string): string | undefined {
  const names = archiveNames(folder);
  return names.find((name) => /^(?:\d+[\s._-]*)?archive$/i.test(name.trim())) ?? names[0];
}

/** Use the team's archive or make the first free "01. Archive" name. */
export function archiveOf(folder: string): string {
  const found = archiveIn(folder);
  if (found) return path.join(folder, found);
  for (let attempt = 1; ; attempt++) {
    const name = `01. Archive${attempt > 1 ? ` (${attempt})` : ''}`;
    const file = path.join(folder, name);
    try {
      fs.mkdirSync(file);
      return file;
    } catch (error) {
      expected(error, 'EEXIST');
      // #2108: A name already taken by an alias is not an archive owned by this folder.
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) return file;
    }
    if (attempt > 99) throw new Error('No archive folder could be made');
  }
}
