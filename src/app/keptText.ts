import { KEPT_TEXT_KEY, type LocalStore } from '../ports';
import { fail, failedWith, ok, type Result } from '../domain/result';
import { editLocal } from './localSettings';
import { checklistDrafts } from './checklistDrafts';

/**
 * Text typed into a form that is not a record yet (the composer and ask box, a new finding, a finding's edit, a closing
 * note, a question asked from the Checklist, the New deal form) lives in a map in memory, per thing it belongs to, so
 * it survives moving to another page or item. Closing the app, a reload or a crash would still throw it away. Each such
 * map is made here and kept through the local store as it changes: shortly after each change, when the window is
 * hidden, and as the page goes. The next start reads the maps back, so each form comes back as it was left. Storage is
 * updated with this window's edits, so drafts brought back survive a second crash and edits to distinct fields merge.
 *
 * What is read back is checked entry by entry, and anything not of the map's shape is dropped, so an unreadable or old
 * entry costs that entry only. Edit fields keep the text they could not save in one of these maps too (editField.tsx).
 */
const SAVE_AFTER_MS = 400;
let local: LocalStore | undefined;
let left: Record<string, unknown> = {};
const maps = new Map<string, Map<string, unknown>>();
const baselines = new Map<string, Map<string, unknown>>();
export let keptChecklistQuestions: ReturnType<typeof checklistDrafts>;

/** Read what the app left once, before the shell loads any screen that makes a draft map. */
export function initializeKeptText(storage: LocalStore) {
  if (local) throw new Error('Kept text is already initialized.');
  try {
    const saved = storage.read(KEPT_TEXT_KEY);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) left = saved as Record<string, unknown>;
  } catch { /* unreadable: nothing to bring back */ }
  local = storage;
  keptChecklistQuestions = checklistDrafts({
    texts: keptDrafts('checklist-ask', isText),
    targets: keptDrafts('checklist-ask-on', isText),
    movedId: moveKey,
  });
}

function draftEntries(value: unknown) {
  const entries = Array.isArray(value) ? value : [];
  return new Map<string, unknown>(entries.filter((entry): entry is [string, unknown] =>
    Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string'));
}

export function readKeptDraft(value: unknown, name: string, key: string): unknown {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, name)) return undefined;
  return draftEntries((value as Record<string, unknown>)[name]).get(key);
}

function mergeDrafts(value: unknown) {
  const merged: Record<string, unknown> = Object.create(null);
  if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(merged, value);
  for (const [name, map] of maps) {
    const baseline = baselines.get(name) ?? new Map();
    const current = draftEntries(Object.hasOwn(merged, name) ? merged[name] : undefined);
    for (const key of baseline.keys()) if (!Map.prototype.has.call(map, key)) current.delete(key);
    for (const [key, text] of map) {
      if (!baseline.has(key) || baseline.get(key) !== text) current.set(key, text);
    }
    if (current.size) {
      merged[name] = [...current];
    } else {
      delete merged[name];
    }
  }
  return Object.keys(merged).length ? merged : null;
}

/** The shell flushes on page hide and after capturing the last text. */
export function saveKeptDrafts() { flushKeptDrafts(); }

function cancelDraftTimer() {
  if (timer === null) return;
  clearTimeout(timer);
  timer = null;
}

export function flushKeptDrafts(): boolean;
export function flushKeptDrafts(outcome: 'result'): Result<void>;
export function flushKeptDrafts(outcome?: 'result'): boolean | Result<void> {
  const finish = (result: Result<void>) => outcome === 'result' ? result : result.ok;
  // An explicit checkpoint leaves the keeper's scheduled write pending if storage refuses.
  if (outcome === undefined) cancelDraftTimer();
  if (!dirty) return finish(ok(undefined));
  if (!local) return finish(fail({ kind: 'failed', message: 'Draft storage is unavailable.' }));
  try {
    const saved = editLocal(local, KEPT_TEXT_KEY, mergeDrafts);
    if (!saved.ok) return finish(saved);
    cancelDraftTimer();
    for (const [name, map] of maps) baselines.set(name, new Map(map));
    dirty = false;
    return finish(ok(undefined));
  } catch (error) {
    return finish(failedWith('Could not save drafts', error));
  }
}
let timer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;
const soon = () => {
  dirty = true;
  if (!timer) timer = setTimeout(saveKeptDrafts, SAVE_AFTER_MS);
};

/** records whose ids changed (a deleted deal kept as a copy): old id → new, for each part of a key between colons */
const renamed = new Map<string, string>();
export const moveKey = (key: string) =>
  renamed.size ? key.split(':').map((part) => renamed.get(part) ?? part).join(':') : key;
let staleOf: (v: unknown) => unknown = (v) => v;

/** a map that asks for a save whenever it changes */
class KeptMap<V> extends Map<string, V> {
  override set(key: string, value: V) {
    const to = moveKey(key);
    super.set(to, to === key ? value : staleOf(value) as V);
    soon();
    return this;
  }
  override get(key: string) { return super.get(moveKey(key)); }
  override has(key: string) { return super.has(moveKey(key)); }
  override delete(key: string) {
    const had = super.delete(moveKey(key));
    if (had) soon();
    return had;
  }
  override clear() {
    super.clear();
    soon();
  }
}

/**
 * A named map holding what the app left at its last close. `valid` checks the shape of stored values.
 * The name must be unique and stay the same from build to build.
 */
export function keptDrafts<V>(name: string, valid: (value: unknown) => value is V): Map<string, V> {
  if (!local) throw new Error('Initialize kept text before making a draft map.');
  const map = new KeptMap<V>();
  for (const [key, value] of draftEntries(left[name])) {
    if (valid(value)) Map.prototype.set.call(map, key, value);
  }
  baselines.set(name, new Map(map));
  maps.set(name, map);
  return map;
}

/**
 * Drafts follow a record's new IDs, including drafts that a form still showing the old record writes later.
 * `stale` marks each moved value so a field asks before writing the text over the new record.
 */
export function renameKept(ids: Record<string, string>, stale: (v: unknown) => unknown = (v) => v) {
  for (const [was, now] of Object.entries(ids)) renamed.set(was, now);
  staleOf = stale;
  // the map's own lookups would move the old key too: the plain ones reach it
  for (const map of maps.values()) {
    for (const [key, value] of [...map]) {
      const to = moveKey(key);
      if (to === key) continue;
      Map.prototype.delete.call(map, key);
      soon();
      if (!Map.prototype.has.call(map, to)) map.set(key, value);
    }
  }
  keptChecklistQuestions.followCopy();
}

/** shape checks for the values the maps hold */
export const isText = (v: unknown): v is string => typeof v === 'string';
export const hasTexts = <K extends string>(...keys: K[]) => (v: unknown): v is Record<K, string> =>
  !!v && typeof v === 'object' && keys.every((k) => typeof (v as Record<string, unknown>)[k] === 'string');
