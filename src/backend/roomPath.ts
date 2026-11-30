/** where a file a person attached in the app is kept (documents.ts): in no deal folder, under its document's id */
export const ATTACHED = '@attachments';
/** a document's path as the data room shows it: the data room's own folder name, then its path inside; an attached file by the name it was attached under */
export const roomPath = (r: { folder: string; rel: string; name?: string }) => {
  const rel = r.folder === ATTACHED && r.name ? r.rel.replace(/[^\\/]*$/, () => r.name!.replace(/[\\/]/g, '_')) : r.rel;
  return `${r.folder.split(/[\\/]/).filter(Boolean).pop() ?? ''}/${rel}`.replace(/^\//, '');
};
