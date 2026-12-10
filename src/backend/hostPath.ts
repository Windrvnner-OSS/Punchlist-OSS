import path from 'node:path';

/** Keys an existing path spelling for comparison, ignoring case on Windows only. */
export function hostPathCaseKey(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.toLowerCase() : value;
}

/** Keys a native path after lexical resolution; casePlatform controls case folding only. */
export function resolvedHostPathKey(value: string, casePlatform = process.platform): string {
  return hostPathCaseKey(path.resolve(value), casePlatform);
}

/** Checks whether a native path is the parent itself or a descendant, without following symlinks. */
export function isWithinHostPath(value: string, parent: string): boolean {
  const relative = path.relative(parent, value);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
