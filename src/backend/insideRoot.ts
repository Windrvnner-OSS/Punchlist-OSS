import { realpathSync } from 'node:fs';
import path from 'node:path';
import { noted } from '../ports/errorNotes';

/** #1885: Use native traversal before a path helper would cancel a POSIX symlink's parent. */
export function needsNativeParentTraversal(root: string): boolean {
  return process.platform !== 'win32' && /(?:^|\/)\.\.(?:\/|$)/.test(root);
}

export function physicalFolderRoot(root: string): string | null {
  if (!needsNativeParentTraversal(root)) return root;
  try {
    return realpathSync.native(root);
  } catch (error) {
    noted(error, 'resolving the root');
    return null;
  }
}

/**
 * A record in the shared change log names a file by its place inside a folder, and another PC wrote it: the place is
 * used only if it stays under that folder. Anything else ('../x', an absolute path, a sibling whose name starts the
 * same as the folder's) is null, and is treated as a file that is not there (#1156).
 */
export function insideRoot(root: string, rel: string): string | null {
  const physical = physicalFolderRoot(root);
  if (physical === null) return null;
  const base = path.resolve(physical);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;     // a drive's top folder already ends in one
  const at = path.resolve(base, rel);
  if (!at.startsWith(prefix)) return null;
  return at;
}
