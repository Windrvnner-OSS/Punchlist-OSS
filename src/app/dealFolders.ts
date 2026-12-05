import type { Folder } from '../domain/model';
import { FOLDER_LABEL_MAX } from './commands/deals';
import { windowsPath } from '../domain/sheets';

/** A folder's own name, the last part of its path, whole. */
export function folderName(path: string) {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1) ?? '';
  return last.trim() ? last : path;
}

/** A folder starts with its own name as its label, which is editable; a name too long for a label is never cut, so it starts with none. */
export function guessLabel(path: string) {
  const name = folderName(path);
  return name.length <= FOLDER_LABEL_MAX ? name : '';
}

export function folderListed(folders: readonly Pick<Folder, 'path'>[], path: string) {
  return folders.some((folder) => windowsPath(folder.path) === windowsPath(path));
}
