import { realpathSync } from 'node:fs';
import path from 'node:path';
import { expected } from '../domain/errors';

/** Resolve existing aliases even when the final component has not appeared yet. */
export function cleanupPath(at: string): string {
  try {
    return realpathSync.native(at);
  } catch (error) {
    expected(error, 'ENOENT');
    const parent = path.dirname(at);
    return parent === at || parent === '.' ? path.resolve(at) : path.join(cleanupPath(parent), path.basename(at));
  }
}

export function atOrInside(at: string, root: string): boolean {
  const relative = path.relative(root, at);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function cleanupPaths(at: string): string[] {
  return [path.resolve(at), cleanupPath(at)];
}

/** #2156: A recursive removal affects both its root and all descendants. */
export function overlapsCleanup(at: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.length > 0 && cleanupPaths(at).some((candidate) =>
    protectedPaths.some((root) => atOrInside(candidate, root) || atOrInside(root, candidate)));
}
