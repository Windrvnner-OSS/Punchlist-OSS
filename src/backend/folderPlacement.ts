import fs from 'node:fs';
import { fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { deeper, rewrite, ruleFrom, type Rule } from '../domain/relink';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { FolderPlace } from '../ports';

export interface FolderPlacementSource {
  folders(dealId: string): Promise<string[]>;
  localOf(dealId: string, folder: string): string;
  here(dealId: string, folder: string, local: string): boolean;
  same(dealId: string, folder: string, candidate: string, shown: boolean): boolean;
}

export const localFolderStyle = process.platform === 'win32' ? 'win32' : 'posix';

export function checkFolderPaths(paths: readonly string[]): Result<void> {
  return paths.every((path) => isFullDataRoomPath(path, localFolderStyle))
    ? ok(undefined)
    : fail(rejected(fullDataRoomPathMessage));
}

export function isDir(file: string | null): boolean {
  try {
    return file !== null && fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Check the supplied local root before the broader rule it teaches. */
function locateChoices(folder: string, top: string, local: string, taught: Rule | null): string[] {
  const direct = rewrite(folder, top, local, localFolderStyle);
  const learned = taught && rewrite(folder, taught.from, taught.to, localFolderStyle);
  return [direct, learned].filter((candidate): candidate is string => !!candidate);
}

export async function locateTop(
  source: FolderPlacementSource, dealIds: string[], top: string, picked: string,
): Promise<Result<FolderPlace[]>> {
  const checked = checkFolderPaths([picked]);
  if (!checked.ok) return checked;
  if (!isDir(picked)) return fail({ kind: 'notFound', message: `${picked} could not be opened` });
  const find = async (at: string) => {
    const taught = ruleFrom(top, at, localFolderStyle);
    const out: FolderPlace[] = [];
    for (const dealId of dealIds) for (const folder of await source.folders(dealId)) {
      if (source.here(dealId, folder, source.localOf(dealId, folder))) continue;
      const hit = locateChoices(folder, top, at, taught).find((candidate) => source.same(dealId, folder, candidate, true));
      if (hit) out.push({ dealId, folder, local: hit });
    }
    return out;
  };
  // The picked folder may be one above the top folder.
  for (const at of [picked, ...deeper(top, picked, localFolderStyle).filter(isDir)]) {
    const out = await find(at);
    if (out.length) return ok(out);
  }
  return ok([]);
}
