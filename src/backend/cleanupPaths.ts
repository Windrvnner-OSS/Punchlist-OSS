import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { chained, expected } from '../domain/errors';
import { errorText } from '../domain/result';
import { isWithinHostPath as atOrInside } from './hostPath';

export { atOrInside };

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

/** #2156: Expand one alias so the next hop still names every folder the shared path depends on. */
function expandCleanupAlias(absolute: string): string | undefined {
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let parent = root;
  for (const [index, part] of parts.entries()) {
    const prefix = path.join(parent, part);
    try {
      if (lstatSync(prefix).isSymbolicLink()) {
        return path.resolve(parent, readlinkSync(prefix), ...parts.slice(index + 1));
      }
    } catch (error) {
      expected(error, 'ENOENT');
      return undefined;
    }
    parent = prefix;
  }
  return undefined;
}

export function cleanupPaths(at: string): string[] {
  const physical = cleanupPath(at);
  const spellings = new Set<string>();
  for (let hop: string | undefined = path.resolve(at); hop !== undefined && !spellings.has(hop);) {
    spellings.add(hop);
    hop = expandCleanupAlias(hop);
  }
  spellings.add(physical);
  return [...spellings];
}

/** #2156: A recursive removal affects both its root and all descendants. */
export function overlapsCleanup(at: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.length > 0 && cleanupSpellingsOverlap(cleanupPaths(at), protectedPaths);
}

function cleanupSpellingsOverlap(candidates: readonly string[], protectedPaths: readonly string[]): boolean {
  return candidates.some((candidate) =>
    protectedPaths.some((root) => atOrInside(candidate, root) || atOrInside(root, candidate)));
}

/** Compare the path as selected and through its aliases against each protected root. */
export function checkedFolderOverlap(label: string, folder: string, roots: readonly string[]): string | null {
  let candidates: string[] | undefined;
  for (const root of roots) {
    try {
      const protectedPaths = cleanupPaths(root);
      candidates ??= cleanupPaths(folder);
      if (cleanupSpellingsOverlap(candidates, protectedPaths)) {
        return `${label} "${folder}" overlaps Punchlist storage "${root}".`;
      }
    } catch (error) {
      throw chained(`Could not check ${label.toLowerCase()} "${folder}" against "${root}"`, error);
    }
  }
  return null;
}

export function folderOverlapProblem(label: string, folder: string, roots: readonly string[]): string | null {
  try {
    return checkedFolderOverlap(label, folder, roots);
  } catch (error) {
    return errorText(error);
  }
}
