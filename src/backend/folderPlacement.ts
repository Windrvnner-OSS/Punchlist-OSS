import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { candidates, deeper, key, profileCandidate, rewrite, ruleFrom, topsOf } from '../domain/relink';
import type { DealFolder, Rule } from '../domain/relink';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { FolderPlace, FolderSearch } from '../ports';
import { insideRoot, needsNativeParentTraversal } from './insideRoot';
import type { Folder } from './logRepository';
import { localDataPath, readLocalDataFile, retainLocalData, writeLocalDataFile } from './localDataFile';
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

/**
 * True only when the folder is not there (ENOENT, ENOTDIR). A refused stat (say EACCES) says nothing about whether
 * the folder exists, so it is noted and counts as not absent.
 */
export function folderIsAbsent(folder: string): boolean {
  try {
    fs.statSync(folder);
    return false;
  } catch (error) {
    notedUnless(error, 'checking whether a folder is absent', 'ENOENT', 'ENOTDIR');
    return isKind(error, 'ENOENT', 'ENOTDIR');
  }
}

/**
 * Whether a closed folder named in a reading is not in the data room now (#2474): the deal folder `top` is on this
 * PC and the folder is not in it. A deal folder that is not on this PC says nothing, so nothing is dropped then.
 */
export function closedFolderAbsent(top: string, rel: string): boolean {
  const at = insideRoot(top, rel);
  return isDir(top) && at !== null && folderIsAbsent(at);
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

type Placements = Record<string, unknown>;
const PLACES = 'folders.json';
const RULES = 'folder-rules.json';
const objectMap = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const savedRule = (value: unknown): value is Rule =>
  objectMap(value) && typeof value.from === 'string' && typeof value.to === 'string';

function decodePlaces(text: string | null): Placements {
  const raw: unknown = JSON.parse(text ?? '{}');
  if (!objectMap(raw)) throw new Error('The saved folder placements are not a map');
  for (const [deal, places] of Object.entries(raw)) {
    if (!objectMap(places) || Object.values(places).some((place) => typeof place !== 'string')) {
      noted(new Error(`Unreadable mappings for ${deal} remain in ${PLACES}`), 'reading folder placements');
    }
  }
  return raw;
}

function decodeRules(text: string | null): unknown[] {
  const raw: unknown = JSON.parse(text ?? '[]');
  if (!Array.isArray(raw)) throw new Error('The saved folder rules are not a list');
  const unreadable = raw.filter((rule) => !savedRule(rule)).length;
  if (unreadable) noted(new Error(`${unreadable} unreadable rules remain in ${RULES}`), 'reading folder rules');
  return raw;
}

function mappedPlace(places: Placements, dealId: string, folder: string): string {
  const mapping = places[dealId];
  const at = objectMap(mapping) ? mapping[folder] : undefined;
  return typeof at === 'string' ? at : folder;
}

function setPlace(places: Placements, dealId: string, folder: string, at: string) {
  const saved = Object.hasOwn(places, dealId) ? places[dealId] : {};
  const prior = objectMap(saved) ? saved : {};
  const damage = !objectMap(saved)
    ? new Error(`The saved folder placements for ${dealId} are unreadable`)
    : Object.hasOwn(prior, folder) && typeof prior[folder] !== 'string'
      ? new Error(`The saved placement for ${folder} in ${dealId} is unreadable`)
      : undefined;
  const next = { ...prior, [folder]: at };
  if (at === folder) delete next[folder];
  Object.defineProperty(places, dealId, { value: next, configurable: true, enumerable: true, writable: true });
  return damage;
}
type PlacementOptions = Omit<FolderPlacementSource, 'localOf'> & {
  local: Pick<Folder, 'read' | 'readBytes' | 'write' | 'move' | 'pathOf' | 'placeWithoutReplacing' | 'remove' | 'list'>;
  home?: string;
};

/** Include the rules taught by saved local placements. The destination uses this PC's path grammar. */
function rulesHere(rules: Rule[], places: Placements): Rule[] {
  const all = [...rules];
  for (const byFolder of Object.values(places)) {
    if (!objectMap(byFolder)) continue;
    for (const [folder, local] of Object.entries(byFolder)) {
      if (typeof local !== 'string') continue;
      const learned = ruleFrom(folder, local, localFolderStyle);
      if (!learned) continue;
      const known = all.some((rule) => key(rule.from) === key(learned.from)
        && key(rule.to, localFolderStyle) === key(learned.to, localFolderStyle));
      if (!known) all.push(learned);
    }
  }
  return all;
}

function placementFiles(local: PlacementOptions['local']) {
  let places: Placements | undefined;
  const warn = (message: string) => noted(new Error(message), 'recovering saved folder placements');
  const readPlaces = () =>
    readLocalDataFile(local, PLACES, (text, bytes) => ({ next: decodePlaces(text), bytes }), warn);
  const loadRules = () => readLocalDataFile(local, RULES, decodeRules, warn);

  function localOf(dealId: string, folder: string): string {
    return mappedPlace(places ??= readDocumentAccess('Reading saved folder placements', readPlaces).next,
      dealId, folder);
  }

  function editPlaces() {
    const { next, bytes } = readPlaces();
    let damage: Error | undefined;
    return {
      next,
      set(dealId: string, folder: string, at: string) {
        const changed = setPlace(next, dealId, folder, at);
        damage ??= changed;
      },
      save() {
        const warning = damage && retainLocalData(local, PLACES, bytes, damage);
        try {
          writeLocalDataFile(local, PLACES, JSON.stringify(next));
          places = next;
        } finally {
          if (warning) warn(warning);
        }
      },
    };
  }

  function saveRules(rules: unknown[]): void {
    try {
      local.write(RULES, JSON.stringify(rules));
    } catch (error) {
      // The confirmed placements are already saved. rulesHere can derive their rules on the next search.
      noted(error, `saving derived folder rules in ${localDataPath(local, RULES)}`);
    }
  }

  return { editPlaces, loadRules, localOf, saveRules };
}

function rulesForPlacements(priorRules: unknown[], selected: FolderPlace[]): unknown[] {
  let rules = priorRules;
  for (const { folder, local } of selected) {
    const learned = ruleFrom(folder, local, localFolderStyle);
    if (learned) {
      rules = [...rules.filter((rule) => !savedRule(rule) || key(rule.from) !== key(learned.from)), learned];
    }
  }
  return rules;
}

async function dealFolders(dealIds: string[], folders: FolderPlacementSource['folders']): Promise<DealFolder[]> {
  const all: DealFolder[] = [];
  for (const dealId of dealIds) {
    for (const folder of await folders(dealId)) all.push({ dealId, folder });
  }
  return all;
}

function findLocalFolder(
  { dealId, folder }: DealFolder, known: Rule[], profileHome: string, same: FolderPlacementSource['same'],
): string | undefined {
  const tries = [...candidates(folder, known, localFolderStyle), profileCandidate(folder, profileHome)];
  return tries.find((candidate) => candidate && same(dealId, folder, candidate, false)) ?? undefined;
}

export function folderPlacement({ local, folders, home, here, same }: PlacementOptions) {
  const { editPlaces, loadRules, localOf, saveRules } = placementFiles(local);

  async function findFolders(dealIds: string[]): Promise<Result<FolderSearch>> {
    const all = await dealFolders(dealIds, folders);
    const edit = editPlaces();
    const known = rulesHere(loadRules().filter(savedRule), edit.next);
    const profileHome = home ?? os.homedir();
    const missing: DealFolder[] = [];
    const empty: DealFolder[] = [];
    let placed = 0;
    for (const target of all) {
      const { dealId, folder } = target;
      const current = mappedPlace(edit.next, dealId, folder);
      if (here(dealId, folder, current)) continue;
      const at = findLocalFolder(target, known, profileHome, same);
      if (at) {
        edit.set(dealId, folder, at);
        placed++;
      } else if (isDir(current)) empty.push(target);
      else missing.push(target);
    }
    if (placed) edit.save();
    const tops = topsOf([...missing, ...empty]);
    return ok({ placed, missing: missing.length, tops, ...(empty.length ? { empty } : {}) });
  }

  async function placeFolders(list: FolderPlace[]): Promise<Result<number>> {
    const checked = checkFolderPaths(list.map(({ local }) => local));
    if (!checked.ok) return checked;
    const selected: FolderPlace[] = [];
    for (const place of list) {
      const { dealId, folder, local: at } = place;
      if ((await folders(dealId)).includes(folder) && same(dealId, folder, at, true)) selected.push(place);
    }
    if (!selected.length) return ok(0);
    // A mapping or rule can be saved during a folder lookup. Merge before writing, with no intervening await.
    const edit = editPlaces();
    const priorRules = loadRules();
    for (const { dealId, folder, local: at } of selected) edit.set(dealId, folder, at);
    const rules = rulesForPlacements(priorRules, selected);
    edit.save();
    if (rules !== priorRules) saveRules(rules);
    return ok(selected.length);
  }

  function saveMapping(dealId: string, folder: string, at: string): void {
    const edit = editPlaces();
    edit.set(dealId, folder, at);
    edit.save();
  }

  return {
    localOf, findFolders, placeFolders, saveMapping,
    locateTop: (dealIds: string[], top: string, picked: string) =>
      locateTop({ folders, localOf, here, same }, dealIds, top, picked),
  };
}
