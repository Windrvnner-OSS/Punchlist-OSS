import { sha256 } from '../domain/sha256';
import fs from 'node:fs';
import path from 'node:path';
import { notedUnless } from '../ports/errorNotes';
import { isKind } from '../domain/errors';
import { isStopCut } from './stopCut';
import { readDocumentAccessAsync } from './documentAccess';
import { isDir, NO_ENTRY } from './folderPlacement';
import { insideRoot, needsNativeParentTraversal } from './insideRoot';
import { statKey, type FileStat } from './statKey';

/**
 * Housekeeping files of the operating system and Office, also those Windows keeps at a drive's root, which a person may
 * not open: not documents, so left out. Every other file is read, dot-named and empty ones included.
 */
const SKIP = /^~\$|^(\.ds_store|thumbs\.db|desktop\.ini|\$recycle\.bin|system volume information)$/i;

/** Dot-named folders and housekeeping do not establish presence. The walk still indexes inside dot-named folders. */
export function housekeeping(parent: string, name: string): boolean {
  return SKIP.test(name) || (name.startsWith('.') && isDir(insideRoot(parent, name)));
}

/** Bound concurrent stats without changing the order of the listing. */
async function fileStats(onDisk: string, entries: fs.Dirent[]) {
  const stats = new Map<string, fs.Stats>();
  const unreadable = new Map<string, string>();
  // a symbolic link is looked at through to what it points at: a file is a file, anything else is named
  const files = entries.filter((e) => e.isFile() || e.isSymbolicLink());
  for (let i = 0; i < files.length; i += 32) {
    await Promise.all(files.slice(i, i + 32).map(async (e) => {
      try {
        const st = await fs.promises.stat(path.join(onDisk, e.name));
        if (st.isFile()) stats.set(e.name, st);
        else unreadable.set(e.name, st.isDirectory() ? 'EISDIR' : 'UNKNOWN');
      } catch (err) {
        const code = (err as { code?: string })?.code ?? '';
        notedUnless(err, 'reading room file details', 'ENOENT');
        // ENOENT on a file is gone since it was listed; on a link it is a link to nothing
        if (code !== 'ENOENT' || e.isSymbolicLink()) unreadable.set(e.name, code || 'UNKNOWN');
      }
    }));
  }
  return { stats, unreadable };
}

/**
 * A file found under a folder: where it is, its place from the folder's top, and its size and date. `unreadable` is the
 * code of the error that stopped its details being read (locked, not allowed, or a share failing for it): it is still
 * listed, with no size or date, so that indexing names it instead of dropping it.
 */
export interface Listed extends FileStat {
  abs: string;
  rel: string;
  birthtimeMs?: number;
  unreadable?: string;
}

/**
 * Every file under a folder, in a fixed order; housekeeping files (SKIP) are left out. Read without holding up
 * everything else this process does: the look at an indexed deal's folders runs on a timer, on a data room of thousands
 * of files over a network drive. `failed`, when given, is filled with the folders that could not be listed, and the
 * code of the error each gave: the listing is then not the whole of what is there.
 */
export type ListingFailure = { dir: string; code: string; error: unknown };

export async function walk(dir: string, failed?: ListingFailure[]): Promise<Listed[]> {
  const out: Listed[] = [];
  const into = async (folder: string, rel: string) => {
    let entries: fs.Dirent[] = [];
    let onDisk = folder;
    try {
      entries = await readDocumentAccessAsync(`Listing ${folder}`, async () => {
        if (!rel && needsNativeParentTraversal(folder)) onDisk = await fs.promises.realpath(folder);
        return fs.promises.readdir(onDisk, { withFileTypes: true });
      }, (error) => !(failed && rel && isKind(error, ...NO_ENTRY)));
    } catch (error) {
      if (!failed || isStopCut(error)) throw error;
      notedUnless(error, 'listing a room folder', 'ENOENT');
      // Callers classify errors against the selected root, not its physical spelling.
      failed.push({ dir: rel ? path.join(dir, rel) : dir, code: (error as { code?: string })?.code ?? '', error });
      return;
    }
    const kept = entries.filter((entry) => !SKIP.test(entry.name))
      .sort((first, second) => first.name < second.name ? -1 : first.name > second.name ? 1 : 0);
    const { stats, unreadable } = await fileStats(onDisk, kept);
    for (const e of kept) {
      const abs = path.join(onDisk, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await into(abs, r);
      else {
        const st = stats.get(e.name);
        const code = unreadable.get(e.name);
        if (st) {
          const { size, mtimeMs, ctimeMs, ino, birthtimeMs } = st;
          out.push({ abs, rel: r, size, mtimeMs, ctimeMs, ino, birthtimeMs });
        }
        else if (code) out.push({ abs, rel: r, size: 0, mtimeMs: 0, ctimeMs: 0, ino: 0, unreadable: code });
      }
    }
  };
  await into(dir, '');
  return out;
}

/** Fingerprint of the paths, sizes and times from one listing (#1800). */
export function listingPrint(files: (FileStat & Pick<Listed, 'rel' | 'birthtimeMs'>)[]): string {
  const lines = files.map((file) => `${file.rel}\u0000${statKey(file)}\u0000${file.birthtimeMs ?? 0}`);
  return sha256(lines.join('\n'), 'hex', 32);
}
