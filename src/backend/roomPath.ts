import path from 'node:path';
import { isFullDataRoomPath } from '../domain/dataRoomPath';
import { foldersOf, inside, matchFolders } from './folderList';

/** where a file a person attached in the app is kept (documents.ts): in no deal folder, under its document's id */
export const ATTACHED = '@attachments';
/** the default folder the app and model see for attached files (#1678, #1685) */
export const ATTACHED_ROOM = 'Attachments';
/**
 * a document's path as the data room shows it: the data room's own folder name, then its path inside; an attached
 * file by the name it was attached under, retaining its deal and install for grouping
 */
export const roomPath = (r: { folder: string; rel: string; name?: string }) => {
  const attachedName = r.name?.replace(/[\\/]/g, '_');
  const rel = r.folder === ATTACHED && attachedName ? r.rel.replace(/[^\\/]*$/, () => attachedName) : r.rel;
  return `${r.folder.split(/[\\/]/).filter(Boolean).pop() ?? ''}/${rel}`.replace(/^\//, '');
};

function isWindowsRoot(folder: string): boolean {
  return !isFullDataRoomPath(folder, 'posix') && isFullDataRoomPath(folder, 'win32');
}

/** Keep literal backslashes in POSIX room names when qualifying an unread notice (#1885). */
export function unreadFolderNoticePath(folder: string, rel: string): string {
  if (isWindowsRoot(folder)) return roomPath({ folder, rel });
  const name = path.posix.basename(folder);
  return name ? `${name}/${rel}` : rel;
}

/** Keep the recorded root's spelling (#1885), including any parent segments. */
export function unreadFolderPath(folder: string, rel: string): string {
  const windows = isWindowsRoot(folder);
  const backslash = path.win32.sep;
  const separator = windows && folder.includes(backslash) ? backslash : path.posix.sep;
  const hasSeparator = folder.endsWith('/') || (windows && folder.endsWith(backslash));
  return folder + (hasSeparator ? '' : separator) + rel.replaceAll('/', separator);
}

/** what the attached folder is shown as when a data-room folder is named exactly Attachments (#1678) */
const ATTACHED_ROOM_APP = 'Attachments (in the app)';
/** a place of a document: where it is kept, and the places the same file has elsewhere */
type Place = { folder: string; rel: string; name?: string; copies?: Place[] };

/**
 * The attached folder is named Attachments (in the app) when a folder segment is exactly Attachments at any
 * data-room place, including copies and folders taken off the deal (#1678). The comparison uses the folder names
 * shown by roomPath. Each distinct folder path is compared once.
 */
export function attachedRoomFor(places: Iterable<Place>): string {
  const compared = new Map<string, boolean>();
  const hasName = (path: string) => {
    if (!compared.has(path)) {
      compared.set(path, path.split(/[\\/]/).some((segment) => segment === ATTACHED_ROOM));
    }
    return compared.get(path)!;
  };
  const clashes = (place: Place): boolean => {
    const own = place.folder !== ATTACHED && (
      hasName(place.folder.split(/[\\/]/).filter(Boolean).pop() ?? '')
      || hasName(place.rel.replace(/[\\/]?[^\\/]*$/, ''))
    );
    return own || (place.copies ?? []).some(clashes);
  };
  for (const place of places) if (clashes(place)) return ATTACHED_ROOM_APP;
  return ATTACHED_ROOM;
}

/**
 * `attachedRoomFor`, found once for each snapshot of a deal's lines and kept until the lines change. A snapshot can
 * change in place, so `version` (how many lines it has applied) is part of the key (#2266).
 */
export function roomCache() {
  const rooms = new WeakMap<object, { version: number; room: string }>();
  return (snapshot: object, version: number, places: () => Iterable<Place>) => {
    const kept = rooms.get(snapshot);
    if (kept?.version === version) return kept.room;
    const room = attachedRoomFor(places());
    rooms.set(snapshot, { version, room });
    return room;
  };
}

/** the folder part of a slash-separated path, as path.posix.dirname gives it ('.' when there is none) */
const dirOf = (slashed: string) => (slashed.includes('/') ? slashed.replace(/\/[^/]*$/, '') || '/' : '.');

/**
 * the folder a place is shown in: the deal's attached folder `room` (`attachedRoomFor`) for an attached file, else its
 * folder in the data room
 */
export const shownFolder = (place: { folder: string; rel: string; name?: string }, room: string) =>
  place.folder === ATTACHED ? room : dirOf(roomPath(place).replace(/\\/g, '/'));

/**
 * the path the app and model see, using the deal's displayed attachment folder for attached files (#1685)
 */
export const shownPath = (r: { folder: string; rel: string; name?: string }, room: string) =>
  r.folder === ATTACHED ? `${shownFolder(r, room)}/${roomPath(r).split('/').pop()}` : roomPath(r);

/** The model's attachment folder path, with captures for the deal and install segments. */
export const ATTACHED_FOLDER_ASKED = /^@attachments(?:[\\/]([^\\/]+)(?:[\\/]([^\\/]+))?)?(?:[\\/]*$|(?=[\\/]))/i;
/**
 * A folder the model names, with the folder it was shown for an attached file (its marker, deal and install) taken as
 * the folder Attachments, which the person sees (#1678)
 */
export const shownAsked = (said: string, room: string) => said.replace(ATTACHED_FOLDER_ASKED, room);

type NamedFolders = { dirs: string[]; found: string[]; shown: string; includes: (place: Place) => boolean };

const dealInAttachmentPath = (said: string, marker: RegExpExecArray | null) =>
  marker?.[0] === said ? marker[1] : undefined;

/** A full attachment path to a deal in the question takes precedence over a data-room name (#1694). */
export function folderReadDeals(deals: string[], said: string): string[] {
  const dealId = dealInAttachmentPath(said, ATTACHED_FOLDER_ASKED.exec(said));
  return dealId && deals.includes(dealId) ? [dealId] : deals;
}

/**
 * Resolve a folder name in one deal (#1678). A data-room path containing the marker can be read as asked.
 * The model's attachment path resolves to the deal's displayed attached folder.
 */
export function foldersNamed(places: Place[], said: string, room: string, dealId: string): NamedFolders {
  const dirs = foldersOf(places.map((place) => shownPath(place, room)));
  const marker = ATTACHED_FOLDER_ASKED.exec(said);
  if (marker) return markedFoldersNamed(places, dirs, said, room, dealId, marker);
  const found = matchFolders(dirs, said);
  const shown = found.length === 1 && found[0] === room ? room : said;
  return { dirs, found, shown, includes: (place) => inside(shownPath(place, room), found) };
}

/** A bare marker also reads any literal data-room folder with that name (#1694). */
function markedFoldersNamed(
  places: Place[], dirs: string[], said: string, room: string, dealId: string, marker: RegExpExecArray,
): NamedFolders {
  const scoped = dealInAttachmentPath(said, marker) === dealId;
  const bare = !marker[1];
  const real = scoped ? [] : matchFolders(dirs.filter((dir) => /(^|\/)@attachments(\/|$)/i.test(dir)), said);
  const attached = (scoped || bare) && places.some((place) => place.folder === ATTACHED);
  const found = attached ? [...real, shownAsked(said, room)] : real;
  const shown = attached ? found.join('; ') : said;
  const includes = (place: Place) => place.folder === ATTACHED ? attached : inside(shownPath(place, room), real);
  return { dirs, found, shown, includes };
}

/** The same display label can name attached files or data-room files in different deals (#1694). */
export function folderReadKey(label: string, docs: { dealId: string; rec: Place }[]): string {
  const places = new Set(docs.map(({ dealId, rec }) => `${dealId}/${rec.folder === ATTACHED ? ATTACHED : ''}`));
  return JSON.stringify([label, [...places].sort()]);
}
