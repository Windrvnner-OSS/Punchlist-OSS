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
 * A folder is unread when a PC found it closed and no PC provides coverage. Each PC's latest reading of a folder
 * stands until that PC reads the folder again; a reading has no age limit. A closed folder that `absentHere` says is
 * not in the data room now is left out. Use journal readings without listing anything on disk. Keep the saved root
 * and relative path for identity.
 */
export function collectUnreadFolders(
  { shuts, sight }: Pick<Journal, 'shuts' | 'sight'>,
  docs: Iterable<DocRecord>,
  folders: readonly string[] | null | undefined,
  absentHere: (folder: string, rel: string) => boolean,
): UnreadFolder[] {
  const activeRoots = folders ? new Set(folders.map(windowsPath)) : null;
  const roots = [...shuts.keys()].filter((folder) => !activeRoots || activeRoots.has(windowsPath(folder)));
  const places = [...docs].flatMap((doc) => [doc, ...(doc.copies ?? [])].map(({ folder, rel }) => ({
    docId: doc.docId, folder, rel,
  })));
  const unread: UnreadFolder[] = [];
  for (const folder of roots) {
    const latest = shuts.get(folder)!;
    const readings = [...latest.values()];
    for (const rel of new Set(readings.flatMap((reading) => reading.shut))) {
      if (absentHere(folder, rel)) continue;
      if (readings.some((reading) => reading.opened.includes(rel))) continue;
      if (coveredByAPcThatCanOpen(places, sight, latest, folder, rel)) continue;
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
  latest: FolderReadings,
  folder: string,
  rel: string,
): boolean {
  for (const place of places) {
    if (place.folder !== folder || !place.rel.startsWith(`${rel}/`)) continue;
    const by = sight.get(place.docId)?.places.get(placeKey(folder, place.rel))?.by;
    for (const pc of by ?? []) {
      const reading = latest.get(pc);
      if (reading && !reading.shut.includes(rel) && !inside(rel, reading.shut)) return true;
    }
  }
  return false;
}

function compareUnreadFolders(first: UnreadFolder, second: UnreadFolder): number {
  if (first.noticePath === second.noticePath) return first.id.localeCompare(second.id);
  return first.noticePath < second.noticePath ? -1 : 1;
}
