import { windowsPath } from './sheets';

/** Split an absolute path into the exact folder and file the log should use. */
export function qaLogPlace(path: string) {
  const drive = /^[a-z]:[\\/]/i.test(path);
  const windows = drive || path.startsWith('\\\\') || path.startsWith('//');
  if (!windows && !path.startsWith('/')) return null;
  const separator = windows ? Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) : path.lastIndexOf('/');
  if (separator >= path.length - 1) return null;
  const root = separator === 0 || (drive && separator === 2);
  return { folder: path.slice(0, separator + Number(root)), file: path.slice(separator + 1) };
}

/** Log identity uses the same case and slash rules as Windows and resolves dot folders (#38). */
export function qaLogFolderKey(folder: string): string {
  const folded = windowsPath(folder);
  const prefix = folded.startsWith('\\\\') ? '\\\\' : folded.startsWith('\\') ? '\\' : '';
  const root = prefix === '\\\\' ? 2 : /^[a-z]:/.test(folded) ? 1 : 0;
  const parts = folded.split('\\').filter(Boolean);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      if (resolved.length > root) resolved.pop();
    } else resolved.push(part);
  }
  return prefix + resolved.join('\\');
}

type LogPlace = { folder: string; file: string };

export function sameLogFile(first: LogPlace, second: LogPlace): boolean {
  return qaLogFolderKey(first.folder) === qaLogFolderKey(second.folder) &&
    windowsPath(first.file) === windowsPath(second.file);
}

export function qaLogPath(log: LogPlace): string {
  const { folder, file } = log;
  if (folder.endsWith('/') || folder.endsWith('\\')) return folder + file;
  return folder + (folder.startsWith('/') ? '/' : '\\') + file;
}
