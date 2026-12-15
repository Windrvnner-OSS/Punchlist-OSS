/**
 * Is this data room one a deal already has? Asked when a new deal is created with folders, before anything is
 * indexed, from the folders' listing the New deal form already made, so no file is read but one.
 *
 *   1. A file matches a deal's document when its file name (in any case, as Windows reads names) and its size are the
 *      same. Each document matches one file at most.
 *   2. A deal holds the same data room when every document of its data room matches one of the new folders' files,
 *      and the smallest matched file is identical to its document by SHA-256.
 *
 * A document attached in the app and in no deal folder is not part of the data room and is not counted.
 *
 * A similar deal name never blocks (decisions: Deal names), and this only asks: the person chooses.
 */
import type { DocRecord } from './documents';
import { isDir } from './folderPlacement';
import { walk } from './roomListing';
import { ATTACHED, roomPath } from './roomPath';
import type { RoomMatch } from '../ports';
export type { RoomMatch };

/** a new folder's file: `room` is its path from the folder's own name, as `roomPath` gives a document's */
interface RoomFile { room: string; size: number }

/** a file name and size as the match compares them */
const nameAndSize = (name: string, size: number) => `${name.toLowerCase()}|${size}`;
const fileName = (filePath: string) => filePath.split(/[\\/]/).pop() ?? '';
const documentNames = (rec: DocRecord) => [rec.name, ...(rec.copies ?? []).map((copy) => copy.name)];

/** whether a document's only places are files attached in the app: it is in no data-room folder */
const onlyAttached = (rec: DocRecord) => [rec, ...(rec.copies ?? [])].every((place) => place.folder === ATTACHED);

interface FileMatch {
  candidates: DocRecord[];
  rec?: DocRecord;
}

function applyAugmentingPath(
  free: DocRecord | undefined, reached: Map<DocRecord, FileMatch>, assigned: Map<DocRecord, FileMatch>,
) {
  while (free) {
    const match: FileMatch = reached.get(free)!;
    const previous = match.rec;
    assigned.set(free, match);
    match.rec = free;
    free = previous;
  }
}

// #2264: Find a free document by following existing assignments.
function findAugmentingPath(start: FileMatch, assigned: Map<DocRecord, FileMatch>) {
  const queue = [start];
  const reached = new Map<DocRecord, FileMatch>();
  for (const match of queue) {
    for (const rec of match.candidates) {
      if (reached.has(rec)) continue;
      reached.set(rec, match);
      const occupied = assigned.get(rec);
      if (occupied) {
        queue.push(occupied);
        continue;
      }
      applyAugmentingPath(rec, reached, assigned);
      return;
    }
  }
}

/** which files a deal's documents match, by name and size; each document matches one file at most */
export function matchesIn<T extends RoomFile>(files: T[], recs: DocRecord[]): { file: T; rec: DocRecord }[] {
  const byKey = new Map<string, DocRecord[]>();
  for (const rec of recs) {
    const names = new Set(documentNames(rec));
    for (const name of names) {
      const key = nameAndSize(name, rec.size);
      byKey.set(key, [...(byKey.get(key) ?? []), rec]);
    }
  }
  const assigned = new Map<DocRecord, FileMatch>();
  const matches = files.map((file): FileMatch => {
    const candidates = byKey.get(nameAndSize(fileName(file.room), file.size)) ?? [];
    const match = { candidates };
    findAugmentingPath(match, assigned);
    return match;
  });
  return matches.flatMap(({ rec }, index) => rec ? [{ file: files[index], rec }] : []);
}

/**
 * The deal's match when it holds the same data room: every document of its data room matches one of `files`, and
 * the smallest matched file is identical. `hashOf` gives a file's SHA-256, or null when it cannot be read.
 */
export function sameRoomAs<T extends RoomFile>(
  dealId: string, files: T[], recs: DocRecord[], hashOf: (file: T) => string | null,
): RoomMatch | null {
  const own = recs.filter((r) => !onlyAttached(r));
  // Break size ties by room path so the same file is checked in either listing order (#2264).
  const ordered = [...files].sort((left, right) => left.room < right.room ? -1 : left.room > right.room ? 1 : 0);
  const matched = matchesIn(ordered, own);
  if (!own.length || matched.length !== own.length) return null;
  const smallest = matched.reduce((least, m) => (m.file.size < least.file.size ? m : least));
  const hash = hashOf(smallest.file);
  if (hash !== smallest.rec.hash) {
    // An interchangeable document may own this hash. Its assignment must still leave a complete match.
    const exact = own.find((rec) => rec.hash === hash);
    const key = nameAndSize(fileName(smallest.file.room), smallest.file.size);
    if (!exact || !documentNames(exact).some((name) => nameAndSize(name, exact.size) === key)) return null;
    const rest = matchesIn(ordered.filter((file) => file !== smallest.file), own.filter((rec) => rec !== exact));
    if (rest.length !== own.length - 1) return null;
  }
  return { dealId, files: files.length, matched: matched.length };
}

/**
 * How many of the deal's data-room documents have a file of the same name and size among `files`: the pairing of
 * `sameRoomAs` without its content check, for a deal that is already a likely duplicate (it never makes one).
 */
export function roomOverlap<T extends RoomFile>(dealId: string, files: T[], recs: DocRecord[]): RoomMatch {
  const own = recs.filter((rec) => !onlyAttached(rec));
  return { dealId, files: files.length, matched: matchesIn(files, own).length, documents: own.length };
}

/** The folders' files as they are now, listed fresh, each with its path from the folder's own name. */
export async function newRoomFiles(paths: string[]) {
  const withRoom = async (folder: string) =>
    (await walk(folder)).map((file) => ({ ...file, room: roomPath({ folder, rel: file.rel }) }));
  return (await Promise.all(paths.filter(isDir).map(withRoom))).flat().filter((file) => !file.unreadable);
}
