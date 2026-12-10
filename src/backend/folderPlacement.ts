import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { candidates, deeper, key, profileCandidate, rewrite, ruleFrom, topsOf } from '../domain/relink';
import type { DealFolder, Rule } from '../domain/relink';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { FolderPlace, FolderSearch } from '../ports';
import { needsNativeParentTraversal } from './insideRoot';
import type { Folder } from './logRepository';
import { noted, notedUnless } from '../ports/errorNotes';
import { expected, isKind } from '../domain/errors';
import { readDocumentAccess } from './documentAccess';

interface FolderPlacementSource {
  folders(dealId: string): Promise<string[]>;
  localOf(dealId: string, folder: string): string;
  here(dealId: string, folder: string, local: string): boolean;
  same(dealId: string, folder: string, candidate: string, shown: boolean): boolean;
}

const localFolderStyle = process.platform === 'win32' ? 'win32' : 'posix';

export function checkFolderPaths(paths: readonly string[]): Result<void> {
  return paths.every((path) => isFullDataRoomPath(path, localFolderStyle))
    ? ok(undefined)
    : fail(rejected(fullDataRoomPathMessage));
}

export function isDir(file: string | null): boolean {
  try {
    return file !== null && fs.statSync(file).isDirectory();
  } catch (error) {
    notedUnless(error, 'checking a folder', 'ENOENT', 'ENOTDIR');
    return false;
  }
}

/** An absent folder is distinct from a failed inventory access probe. */
export function folderExistsForRead(folder: string): boolean {
  return readDocumentAccess(`Checking ${folder}`, () => {
    try {
      return fs.statSync(folder).isDirectory();
    } catch (error) {
      expected(error, 'ENOENT', 'ENOTDIR');
      return false;
    }
  });
}

/** Errors that say this folder may not be opened, without putting the rest of the data room at fault. */
export const NO_ENTRY = ['EACCES', 'EPERM'];

function closedFolderLists() {
  const lists = new Map<string, string[] | 'shut' | null>();
  return (root: string, dir: string) => {
    if (!lists.has(dir)) lists.set(dir, readDocumentAccess('Listing a document parent folder', () => {
      try {
        return fs.readdirSync(dir);
      } catch (error) {
        if (dir !== root && isKind(error, ...NO_ENTRY)) {
          expected(error, ...NO_ENTRY);
          return 'shut';
        }
        expected(error, 'ENOENT', 'ENOTDIR');
        return null;
      }
    }));
    return lists.get(dir) ?? null;
  };
}

function closedParent(root: string, rel: string, names: ReturnType<typeof closedFolderLists>): string | null {
  let dir = root;
  const on: string[] = [];
  for (const part of rel.split('/').slice(0, -1)) {
    const listed = names(root, dir);
    if (listed === 'shut') return on.join('/');
    if (listed === null || !listed.includes(part)) return null;
    dir = path.join(dir, part);
    on.push(part);
  }
  return names(root, dir) === 'shut' ? on.join('/') : null;
}

function resolveDocumentRoot(folder: string): string | null {
  try {
    return fs.realpathSync.native(folder);
  } catch (error) {
    expected(error, 'ENOENT', 'ENOTDIR');
    return null;
  }
}

/** Reuse directory listings while checking several places for closed parents. */
export function closedFolderReader() {
  const names = closedFolderLists();
  return (folder: string, rel: string) => {
    const root = needsNativeParentTraversal(folder)
      ? readDocumentAccess('Resolving the document root', () => resolveDocumentRoot(folder))
      : folder;
    return root === null ? null : closedParent(root, rel, names);
  };
}

/** Check the supplied local root before the broader rule it teaches. */
function locateChoices(folder: string, top: string, local: string, taught: Rule | null): string[] {
  const direct = rewrite(folder, top, local, localFolderStyle);
  const learned = taught && rewrite(folder, taught.from, taught.to, localFolderStyle);
  return [direct, learned].filter((candidate): candidate is string => !!candidate);
}

async function locateTop(
  source: FolderPlacementSource, dealIds: string[], top: string, picked: string,
): Promise<Result<FolderPlace[]>> {
  const checked = checkFolderPaths([picked]);
  if (!checked.ok) return checked;
  if (!isDir(picked)) return fail({ kind: 'notFound', message: `${picked} could not be opened` });
  const find = async (at: string) => {
    const taught = ruleFrom(top, at, localFolderStyle);
    const out: FolderPlace[] = [];
    for (const dealId of dealIds) {
      for (const folder of await source.folders(dealId)) {
        if (source.here(dealId, folder, source.localOf(dealId, folder))) continue;
        const choices = locateChoices(folder, top, at, taught);
        const hit = choices.find((candidate) => source.same(dealId, folder, candidate, true));
        if (hit) out.push({ dealId, folder, local: hit });
      }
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

type Placements = Record<string, Record<string, string>>;
type PlacementOptions = Omit<FolderPlacementSource, 'localOf'> & {
  local: Pick<Folder, 'read' | 'write'>;
  home?: string;
};

/** Include the rules taught by saved local placements. The destination uses this PC's path grammar. */
function rulesHere(rules: Rule[], places: Placements): Rule[] {
  const all = [...rules];
  for (const byFolder of Object.values(places)) {
    for (const [folder, local] of Object.entries(byFolder)) {
      const learned = ruleFrom(folder, local, localFolderStyle);
      if (!learned) continue;
      const known = all.some((rule) => key(rule.from) === key(learned.from)
        && key(rule.to, localFolderStyle) === key(learned.to, localFolderStyle));
      if (!known) all.push(learned);
    }
  }
  return all;
}

function readRules(local: PlacementOptions['local']): Rule[] {
  try {
    const rules = JSON.parse(local.read('folder-rules.json') ?? '[]');
    if (!Array.isArray(rules)) return [];
    return rules.filter((rule) => typeof rule?.from === 'string' && typeof rule?.to === 'string');
  } catch (error) {
    noted(error, 'reading the folder rules');
    return [];
  }
}

export function folderPlacement({ local, folders, home, here, same }: PlacementOptions) {
  let places: Placements | undefined;
  const placesOf = () => places ??= readDocumentAccess('Reading saved folder placements', () =>
    JSON.parse(local.read('folders.json') ?? '{}') as Placements);
  let rules = readRules(local);
  const localOf = (dealId: string, folder: string) => placesOf()[dealId]?.[folder] ?? folder;
  const savePlaces = () => local.write('folders.json', JSON.stringify(placesOf()));
  const setPlace = (dealId: string, folder: string, at: string) => {
    const current = placesOf();
    places = { ...current, [dealId]: { ...current[dealId], [folder]: at } };
  };

  async function findFolders(dealIds: string[]): Promise<Result<FolderSearch>> {
    const known = rulesHere(rules, placesOf());
    const profileHome = home ?? os.homedir();
    const missing: DealFolder[] = [];
    const empty: DealFolder[] = [];
    let placed = 0;
    for (const dealId of dealIds) {
      for (const folder of await folders(dealId)) {
        const current = localOf(dealId, folder);
        if (here(dealId, folder, current)) continue;
        const tries = [...candidates(folder, known, localFolderStyle), profileCandidate(folder, profileHome)];
        const at = tries.find((candidate) => candidate && same(dealId, folder, candidate, false));
        if (at) {
          setPlace(dealId, folder, at);
          placed++;
        } else {
          (isDir(current) ? empty : missing).push({ dealId, folder });
        }
      }
    }
    if (placed) savePlaces();
    const tops = topsOf([...missing, ...empty]);
    return ok({ placed, missing: missing.length, tops, ...(empty.length ? { empty } : {}) });
  }

  async function placeFolders(list: FolderPlace[]): Promise<Result<number>> {
    const checked = checkFolderPaths(list.map(({ local }) => local));
    if (!checked.ok) return checked;
    let saved = 0;
    for (const place of list) {
      const { dealId, folder, local: at } = place;
      if (!(await folders(dealId)).includes(folder) || !same(dealId, folder, at, true)) continue;
      setPlace(dealId, folder, at);
      saved++;
      const learned = ruleFrom(folder, at, localFolderStyle);
      if (learned) rules = [...rules.filter((rule) => key(rule.from) !== key(learned.from)), learned];
    }
    if (saved) {
      savePlaces();
      local.write('folder-rules.json', JSON.stringify(rules));
    }
    return ok(saved);
  }

  function saveMapping(dealId: string, folder: string, at: string): void {
    setPlace(dealId, folder, at);
    if (at === folder) delete placesOf()[dealId][folder];
    savePlaces();
  }

  return {
    localOf, findFolders, placeFolders, saveMapping,
    locateTop: (dealIds: string[], top: string, picked: string) =>
      locateTop({ folders, localOf, here, same }, dealIds, top, picked),
  };
}
