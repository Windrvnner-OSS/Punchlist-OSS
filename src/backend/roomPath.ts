import { folderKey, matchFolders } from './folderList';

/** where a file a person attached in the app is kept (documents.ts): in no deal folder, under its document's id */
export const ATTACHED = '@attachments';
/** the folder an attached file is shown in (#1678); the model's path to it keeps its marker, deal and install */
export const ATTACHED_ROOM = 'Attachments';
/**
 * a document's path as the data room shows it: the data room's own folder name, then its path inside; an attached
 * file by the name it was attached under
 */
export const roomPath = (r: { folder: string; rel: string; name?: string }) => {
  const attachedName = r.name?.replace(/[\\/]/g, '_');
  const rel = r.folder === ATTACHED && attachedName ? r.rel.replace(/[^\\/]*$/, () => attachedName) : r.rel;
  return `${r.folder.split(/[\\/]/).filter(Boolean).pop() ?? ''}/${rel}`.replace(/^\//, '');
};

/** what the attached folder is shown as in a deal whose data room has a folder that reads like Attachments (#1678) */
export const ATTACHED_ROOM_APP = 'Attachments (in the app)';
/** a place of a document: where it is kept, and the places the same file has elsewhere */
type Place = { folder: string; rel: string; name?: string; copies?: Place[] };

/**
 * the name the attached folder is shown by in a deal (#1678): Attachments, unless a data-room folder of the deal reads
 * as Attachments does (folderKey: case, a leading number and the word "folder" aside), at any of its places, copies
 * and folders taken off the deal included; then Attachments (in the app). A deal folder's own name and the folders
 * inside it are the ones a place shows (roomPath). Each distinct folder is compared once, not once per document.
 */
export function attachedRoomFor(places: Iterable<Place>): string {
  const key = folderKey(ATTACHED_ROOM);
  const compared = new Map<string, boolean>();
  /** whether this folder path, slash or backslash separated, has a segment that reads like Attachments */
  const reads = (path: string) => {
    if (!compared.has(path)) compared.set(path, path.split(/[\\/]/).some((name) => name && folderKey(name) === key));
    return compared.get(path)!;
  };
  const clashes = (place: Place): boolean => {
    const own = place.folder !== ATTACHED && (reads(place.folder.split(/[\\/]/).filter(Boolean).pop() ?? '')
      || reads(place.rel.replace(/[\\/]?[^\\/]*$/, '')));
    return own || (place.copies ?? []).some(clashes);
  };
  for (const place of places) if (clashes(place)) return ATTACHED_ROOM_APP;
  return ATTACHED_ROOM;
}

/** `attachedRoomFor`, found once for each snapshot of a deal's lines and kept until the lines change */
export function roomCache() {
  const rooms = new WeakMap<object, string>();
  return (snapshot: object, places: () => Iterable<Place>) => {
    if (!rooms.has(snapshot)) rooms.set(snapshot, attachedRoomFor(places()));
    return rooms.get(snapshot)!;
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
 * where a document is in the folders a person names: as `roomPath`, except a file attached in the app, which is in the
 * deal's attached folder `room` (`attachedRoomFor`), not under its marker, deal and install (#1678). The model's
 * document paths stay `roomPath`.
 */
export const shownPath = (r: { folder: string; rel: string; name?: string }, room: string) =>
  r.folder === ATTACHED ? `${shownFolder(r, room)}/${roomPath(r).split('/').pop()}` : roomPath(r);

/** the folder of an attached file as the model names it: its marker, then the deal and the install */
export const ATTACHED_FOLDER_ASKED = /^@attachments(?:[\\/][^\\/]+){0,2}(?=[\\/]|$)/i;
/**
 * A folder the model names, with the folder it was shown for an attached file (its marker, deal and install) taken as
 * the folder Attachments, which the person sees (#1678)
 */
export const shownAsked = (said: string, room: string) => said.replace(ATTACHED_FOLDER_ASKED, room);

/**
 * The folders of one deal a name means, and the name to show for them: the folder as asked first, named as asked,
 * for a data-room folder; else as the deal shows its attached folder `room` (#1678), which the model names by
 * its marker, deal and install, or by words of it that the room's name holds
 */
export function foldersNamed(dirs: string[], said: string, room: string): { found: string[]; shown: string } {
  // the marker names the attached folder, not a data-room folder that merely reads like it (`matchFolders` drops the
  // `@`), unless the data room really has a folder named with the marker
  const marked = ATTACHED_FOLDER_ASKED.test(said) && !dirs.some((d) => /(^|\/)@attachments(\/|$)/i.test(d));
  const direct = marked ? [] : matchFolders(dirs, said);
  if (direct.some((d) => d !== room)) return { found: direct, shown: said };
  const shown = shownAsked(said, room);
  const found = direct.length ? direct : matchFolders(dirs, shown);
  return { found, shown: found.length && found.every((d) => d === room) ? room : shown };
}
