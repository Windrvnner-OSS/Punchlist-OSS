import fs from 'node:fs';
import os from 'node:os';
import { isKind } from '../domain/errors';
import { fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { candidates, deeper, key, profileCandidate, rewrite, ruleFrom, topsOf } from '../domain/relink';
import type { DealFolder, Rule } from '../domain/relink';
import { fail, ok, rejected, type Result } from '../domain/result';
import type { FolderPlace, FolderSearch } from '../ports';
import type { Folder } from './logRepository';
import { localDataPath, readLocalDataFile, writeLocalDataFile } from './localDataFile';
import { noted, notedUnless } from '../ports/errorNotes';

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
  const prior = Object.hasOwn(places, dealId) ? places[dealId] : {};
  if (!objectMap(prior)) throw new Error(`The saved folder placements for ${dealId} are unreadable`);
  const next = { ...prior, [folder]: at };
  if (at === folder) delete next[folder];
  Object.defineProperty(places, dealId, { value: next, configurable: true, enumerable: true, writable: true });
}
type PlacementOptions = Omit<FolderPlacementSource, 'localOf'> & {
  local: Pick<Folder, 'read' | 'write' | 'move' | 'pathOf'>;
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

export function folderPlacement({ local, folders, home, here, same }: PlacementOptions) {
  let places: Placements | undefined;
  const warn = (message: string) => noted(new Error(message), 'recovering saved folder placements');
  const readPlaces = () => readLocalDataFile(local, PLACES, decodePlaces, warn);
  const loadPlaces = () => places ??= readPlaces();
  const loadRules = () => readLocalDataFile(local, RULES, decodeRules, warn);
  const localOf = (dealId: string, folder: string) => {
    try {
      return mappedPlace(loadPlaces(), dealId, folder);
    } catch (error) {
      if (isKind(error, 'LOCAL_DATA_RECOVERY_PENDING')) throw error;
      noted(error, `reading ${PLACES}`);
      return folder;
    }
  };
  const savePlaces = (next: Placements) => {
    writeLocalDataFile(local, PLACES, JSON.stringify(next));
    places = next;
  };

  async function findFolders(dealIds: string[]): Promise<Result<FolderSearch>> {
    const next = { ...readPlaces() };
    const known = rulesHere(loadRules().filter(savedRule), next);
    const profileHome = home ?? os.homedir();
    const missing: DealFolder[] = [];
    const empty: DealFolder[] = [];
    let placed = 0;
    for (const dealId of dealIds) {
      for (const folder of await folders(dealId)) {
        const current = mappedPlace(next, dealId, folder);
        if (here(dealId, folder, current)) continue;
        const tries = [...candidates(folder, known, localFolderStyle), profileCandidate(folder, profileHome)];
        const at = tries.find((candidate) => candidate && same(dealId, folder, candidate, false));
        if (at) {
          setPlace(next, dealId, folder, at);
          placed++;
        } else {
          (isDir(current) ? empty : missing).push({ dealId, folder });
        }
      }
    }
    if (placed) savePlaces(next);
    const tops = topsOf([...missing, ...empty]);
    return ok({ placed, missing: missing.length, tops, ...(empty.length ? { empty } : {}) });
  }

  async function placeFolders(list: FolderPlace[]): Promise<Result<number>> {
    const checked = checkFolderPaths(list.map(({ local }) => local));
    if (!checked.ok) return checked;
    const next = { ...readPlaces() };
    const priorRules = loadRules();
    let rules = priorRules;
    let saved = 0;
    for (const place of list) {
      const { dealId, folder, local: at } = place;
      if (!(await folders(dealId)).includes(folder) || !same(dealId, folder, at, true)) continue;
      setPlace(next, dealId, folder, at);
      saved++;
      const learned = ruleFrom(folder, at, localFolderStyle);
      if (learned) {
        rules = [...rules.filter((rule) => !savedRule(rule) || key(rule.from) !== key(learned.from)), learned];
      }
    }
    if (!saved) return ok(0);
    savePlaces(next);
    if (rules !== priorRules) {
      try {
        local.write(RULES, JSON.stringify(rules));
      } catch (error) {
        // The confirmed placements are already saved. rulesHere can derive their rules on the next search.
        noted(error, `saving derived folder rules in ${localDataPath(local, RULES)}`);
      }
    }
    return ok(saved);
  }

  function saveMapping(dealId: string, folder: string, at: string): void {
    const next = { ...readPlaces() };
    setPlace(next, dealId, folder, at);
    savePlaces(next);
  }

  return {
    localOf, findFolders, placeFolders, saveMapping,
    locateTop: (dealIds: string[], top: string, picked: string) =>
      locateTop({ folders, localOf, here, same }, dealIds, top, picked),
  };
}
