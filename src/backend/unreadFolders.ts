import { sha256 } from '../domain/sha256';
import { windowsPath } from '../domain/sheets';
import type { UnreadFolder } from '../ports';
import { placeKey, type Journal } from './documentJournal';
import type { DocRecord } from './documents';
import { inside } from './folderList';
import { unreadFolderNoticePath, unreadFolderPath } from './roomPath';

type KnownPlace = Pick<DocRecord, 'docId' | 'folder' | 'rel'>;
type FolderReadings = NonNullable<ReturnType<Journal['shuts']['get']>>;

/**
 * A folder is unread when a PC still in use found it closed and no PC still in use provides coverage.
 * Use journal readings without listing anything on disk. Keep the saved root and relative path for identity.
 */
export function collectUnreadFolders(
  { reads, shuts, sight }: Pick<Journal, 'reads' | 'shuts' | 'sight'>,
  docs: Iterable<DocRecord>,
  folders: readonly string[] | null | undefined,
  cutoff: string,
): UnreadFolder[] {
  const activeRoots = folders ? new Set(folders.map(windowsPath)) : null;
  const roots = [...shuts.keys()].filter((folder) => !activeRoots || activeRoots.has(windowsPath(folder)));
  const places = [...docs].flatMap((doc) => [doc, ...(doc.copies ?? [])].map(({ folder, rel }) => ({
    docId: doc.docId, folder, rel,
  })));
  const unread: UnreadFolder[] = [];
  for (const folder of roots) {
    const readTimes = reads.get(folder);
    const inUse = new Map([...shuts.get(folder)!.entries()]
      .filter(([pc]) => (readTimes?.get(pc) ?? '') >= cutoff));
    const readings = [...inUse.values()];
    for (const rel of new Set(readings.flatMap((reading) => reading.shut))) {
      if (readings.some((reading) => reading.opened.includes(rel))) continue;
      if (coveredByAPcThatCanOpen(places, sight, inUse, folder, rel)) continue;
      unread.push({
        id: sha256(placeKey(folder, rel)),
        path: unreadFolderPath(folder, rel),
        noticePath: roots.length > 1 ? unreadFolderNoticePath(folder, rel) : rel,
      });
    }
  }
  return unread.sort(compareUnreadFolders);
}

// See the closed-folder coverage decision in docs/decisions.md.
function coveredByAPcThatCanOpen(
  places: KnownPlace[],
  sight: Journal['sight'],
  inUse: FolderReadings,
  folder: string,
  rel: string,
): boolean {
  for (const place of places) {
    if (place.folder !== folder || !place.rel.startsWith(`${rel}/`)) continue;
    const by = sight.get(place.docId)?.places.get(placeKey(folder, place.rel))?.by;
    for (const pc of by ?? []) {
      const reading = inUse.get(pc);
      if (reading && !reading.shut.includes(rel) && !inside(rel, reading.shut)) return true;
    }
  }
  return false;
}

function compareUnreadFolders(first: UnreadFolder, second: UnreadFolder): number {
  if (first.noticePath === second.noticePath) return first.id.localeCompare(second.id);
  return first.noticePath < second.noticePath ? -1 : 1;
}
