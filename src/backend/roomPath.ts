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

/** the folder part of a slash-separated path, as path.posix.dirname gives it ('.' when there is none) */
const dirOf = (slashed: string) => (slashed.includes('/') ? slashed.replace(/\/[^/]*$/, '') || '/' : '.');

/** the folder a place is shown in: the attachments room for an attached file, else its folder in the data room */
export const shownFolder = (place: { folder: string; rel: string; name?: string }) =>
  place.folder === ATTACHED ? ATTACHED_ROOM : dirOf(roomPath(place).replace(/\\/g, '/'));

/**
 * where a document is in the folders a person names: as `roomPath`, except a file attached in the app, which is in the
 * folder Attachments, not under its marker, deal and install (#1678). The model's document paths stay `roomPath`.
 */
export const shownPath = (r: { folder: string; rel: string; name?: string }) =>
  r.folder === ATTACHED ? `${shownFolder(r)}/${roomPath(r).split('/').pop()}` : roomPath(r);

/**
 * A folder the model names, with the folder it was shown for an attached file (its marker, deal and install) taken as
 * the folder Attachments, which the person sees (#1678)
 */
export const shownAsked = (said: string) =>
  said.replace(/^@attachments(?:[\\/][^\\/]+){0,2}(?=[\\/]|$)/i, ATTACHED_ROOM);
