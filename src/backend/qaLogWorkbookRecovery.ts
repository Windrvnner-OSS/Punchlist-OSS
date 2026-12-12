import fs from 'node:fs';
import path from 'node:path';
import { noted, notedUnless } from '../ports/errorNotes';
import { workingPrefix } from './qaLogReceipts';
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

export type KeptWorkingFile = { kind: 'old' | 'kept' | 'left'; archiveId: string; baseHash: string };
export function keptWork(prefix: string, name: string): KeptWorkingFile | undefined {
  if (!name.startsWith(prefix)) return undefined;
  const suffix = name.slice(prefix.length);
  const matched = /^(?:[0-9a-f]{8}|[0-9a-f]{32})\.([0-9a-f]{64})\.([0-9a-f]{64})\.(old|kept|left)$/.exec(suffix);
  if (!matched) return undefined;
  return { kind: matched[3] as 'old' | 'kept' | 'left', archiveId: matched[1], baseHash: matched[2] };
}

export function archiveRecord(aside: string): string {
  return `${aside.slice(0, -4)}.archive`;
}

export function rememberArchive(aside: string, name: string): void {
  try {
    fs.writeFileSync(archiveRecord(aside), name, { flag: 'wx' });
  } catch (error) {
    notedUnless(error, 'recording the dated Q&A archive', 'EEXIST');
  }
}

/** #278: A verified dated copy can account for older identical recovery files without removing any of them. */
export function recordArchivedBaselines(
  folder: string, file: string, hash: string, archiveName: string, earlier: string[],
): void {
  const prefix = workingPrefix(file);
  try {
    for (const name of earlier) {
      const work = keptWork(prefix, name);
      if (work?.kind !== 'old' || work.baseHash !== hash) continue;
      // The reader verifies the actual recovery bytes. A peer edit at this name will not match the receipt.
      rememberArchive(path.join(folder, name), archiveName);
    }
  } catch (error) {
    noted(error, 'recording archived Q&A recovery versions');
  }
}
