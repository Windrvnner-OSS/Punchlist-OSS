import { sha256 } from '../domain/sha256';
import { windowsPath } from '../domain/sheets';
import type { UnreadFolder } from '../ports';
import { placeKey, type Journal } from './documentJournal';
import type { DocRecord } from './documents';
import { unreadFolderNoticePath, unreadFolderPath } from './roomPath';

/**
 * A folder is unread when a PC still in use found it closed, no such PC opened it, and no known document is inside.
 * Use journal readings without listing anything on disk. Keep the saved root and relative path for identity.
 */
export function collectUnreadFolders(
  { reads, shuts }: Pick<Journal, 'reads' | 'shuts'>,
  docs: Iterable<DocRecord>,
  folders: readonly string[] | null | undefined,
  cutoff: string,
): UnreadFolder[] {
  const activeRoots = folders ? new Set(folders.map(windowsPath)) : null;
  const roots = [...shuts.keys()].filter((folder) => !activeRoots || activeRoots.has(windowsPath(folder)));
  const places = [...docs].flatMap((doc) => [doc, ...(doc.copies ?? [])]);
  const unread: UnreadFolder[] = [];
  for (const folder of roots) {
    const readTimes = reads.get(folder);
    const inUse = [...shuts.get(folder)!.entries()]
      .filter(([pc]) => (readTimes?.get(pc) ?? '') >= cutoff)
      .map(([, reading]) => reading);
    for (const rel of new Set(inUse.flatMap((reading) => reading.shut))) {
      if (inUse.some((reading) => reading.opened.includes(rel))) continue;
      if (places.some((place) => place.folder === folder && place.rel.startsWith(`${rel}/`))) continue;
      unread.push({
        id: sha256(placeKey(folder, rel)),
        path: unreadFolderPath(folder, rel),
        noticePath: roots.length > 1 ? unreadFolderNoticePath(folder, rel) : rel,
      });
    }
  }
  return unread.sort(compareUnreadFolders);
}

function compareUnreadFolders(first: UnreadFolder, second: UnreadFolder): number {
  if (first.noticePath === second.noticePath) return first.id.localeCompare(second.id);
  return first.noticePath < second.noticePath ? -1 : 1;
}
