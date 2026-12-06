import fs from 'node:fs';
import path from 'node:path';

/** Where to look for LibreOffice; every part is replaceable so tests need no installed copy. */
export interface SofficeSearch {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  /** The folder of the LibreOffice copy bundled with the app, holding `program/` (installer-provided). */
  bundledRoot?: string;
}

/** True for a regular file; a folder named `soffice` on PATH is not LibreOffice. */
export function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** The installed locations, tried in order. */
function installedPaths(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') return ['C:\\Program Files\\LibreOffice\\program\\soffice.exe'];
  return ['/usr/bin/soffice', '/usr/local/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'];
}

/** The PATH folders: the variable is case-insensitive on Windows, empty entries are dropped, quotes are stripped. */
function pathFolders(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const windows = platform === 'win32';
  const key = Object.keys(env).find((name) => (windows ? name.toUpperCase() === 'PATH' : name === 'PATH'));
  const entries = (key ? env[key] ?? '' : '').split(windows ? ';' : ':');
  return entries.map((entry) => (windows ? entry.replace(/^"(.*)"$/, '$1') : entry)).filter(Boolean);
}

/**
 * Locate LibreOffice, or return null when none is found. One rule for the whole app (docs/decisions.md): the copy
 * bundled with the app first, then the installed locations, then `soffice` on PATH. A PATH entry that is not an
 * absolute folder is skipped.
 */
export function findSoffice(search: SofficeSearch = {}): string | null {
  const { platform = process.platform, env = process.env, exists = isFile, bundledRoot } = search;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const program = platform === 'win32' ? 'soffice.exe' : 'soffice';
  const bundled = bundledRoot ? [paths.join(bundledRoot, 'program', program)] : [];
  const onPath = pathFolders(platform, env).filter((folder) => paths.isAbsolute(folder));
  const candidates = [...bundled, ...installedPaths(platform), ...onPath.map((folder) => paths.join(folder, program))];
  return candidates.find((candidate) => exists(candidate)) ?? null;
}
