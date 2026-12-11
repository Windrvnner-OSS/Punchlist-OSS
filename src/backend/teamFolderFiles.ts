import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';

/** A file of the app's records, as logRepository names them. */
const RECORDS = /^changes-.+\.jsonl$/;

export function hasTeamRecords(entries: fs.Dirent[]): boolean {
  return entries.some((entry) => entry.isFile() && RECORDS.test(entry.name));
}

export function sameFolder(first: string, second: string): boolean {
  // Windows ignores the case of a path.
  const folderKey = (folder: string) => process.platform === 'win32'
    ? path.resolve(folder).toLowerCase() : path.resolve(folder);
  return folderKey(first) === folderKey(second);
}

/** Check that the folder can be listed and written before changing the active folder. */
export function unusable(folder: string): string | null {
  const probe = path.join(folder, `.punchlist-${randomUUID()}.tmp`);
  try {
    fs.readdirSync(folder);
    fs.writeFileSync(probe, '');
    return null;
  } catch (error) {
    return errorText(error);
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch (error) { noted(error, 'removing the probe file'); /* An empty probe that cannot be removed is ignored. */ }
  }
}
