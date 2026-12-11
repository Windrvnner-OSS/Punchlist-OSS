import { z } from 'zod';
import type { LocalEdit } from '../ports/local';
import type { LocalStore } from '../ports';
import { failedWith, ok, type Failure, type Result } from '../domain/result';
import type { Store } from './store';
import { DEFAULT_PREFS, type Prefs, type State } from './state';

function seenUpdates(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] =>
    typeof entry[1] === 'string'));
}

const preferences = z.object({
  model: z.string().nullable().catch(DEFAULT_PREFS.model),
  qaSeen: z.unknown().optional().transform(seenUpdates),
});

export function prefsFrom(value: unknown) {
  const parsed = preferences.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_PREFS;
}

export const aliveFrom = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

export function stampWindow(value: unknown, windowId: string, now: string, staleMs: number) {
  const time = Date.parse(now);
  const recent = ([, at]: [string, unknown]) => typeof at === 'string' && time - Date.parse(at) < staleMs;
  const live = Object.fromEntries(Object.entries(aliveFrom(value)).filter(recent));
  return { ...live, [windowId]: now };
}

export function removeWindow(value: unknown, windowId: string) {
  const live = { ...aliveFrom(value) };
  delete live[windowId];
  return live;
}

export type PrefsChange = Partial<Prefs> | ((current: Prefs) => Partial<Prefs>);

function preferenceFields(value: unknown, errorMessage: string): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(errorMessage);
  return value as Record<string, unknown>;
}

/** A seen edit can remove stale decoded marks, but cannot overwrite or erase unreadable marks. */
function updatedSeenMarks(value: unknown, update: Record<string, string>): Record<string, unknown> {
  const marks = preferenceFields(value, 'The stored Q&A marks are not a map');
  const unreadable = Object.entries(marks).filter(([, mark]) => typeof mark !== 'string');
  for (const [id] of unreadable) {
    if (Object.hasOwn(update, id)) throw new Error(`The stored mark for ${id} is unreadable`);
  }
  return { ...Object.fromEntries(unreadable), ...update };
}

export function updatedPrefs(value: unknown, change: PrefsChange): Record<string, unknown> {
  const raw = preferenceFields(value, 'The stored preferences are not a record');
  const update = typeof change === 'function' ? change(prefsFrom(value)) : change;
  if (update.model !== undefined && raw.model != null && typeof raw.model !== 'string') {
    throw new Error('The stored model choice is unreadable');
  }
  if (update.qaSeen === undefined) return { ...raw, ...update };
  return { ...raw, ...update, qaSeen: updatedSeenMarks(raw.qaSeen, update.qaSeen) };
}

/** Before replacing an unreadable slot, keep its source or refuse the edit on a store without recovery. */
export function retainUnreadable(retain: Parameters<LocalEdit<unknown>>[1], message: string): void {
  const cause = new Error(message);
  if (!retain) throw cause;
  retain(cause);
}

/** Browser adapters already read live values. A bridged snapshot checks for concurrent edits before committing. */
export function editLocal<T>(local: LocalStore, key: string, edit: LocalEdit<T>): Result<T> {
  if (local.update) return local.update(key, edit);
  const next = edit(local.read(key));
  const saved = local.write(key, next);
  return saved.ok ? ok(next) : saved;
}

export function localChangeNotice(store: Store, message: string, error: Failure, save: () => Result<void>) {
  const retry = store.localNotice('Retry', () => {
    const result = save();
    return result.ok ? ok({ kind: 'action', data: null }) : result;
  });
  store.toast(`${message} ${error.message}`, 'warn', retry, 'stays');
}

export function savePreferenceChange(store: Store, change: PrefsChange, current = () => true) {
  const save = () => current() ? store.savePrefs(change) : ok(undefined);
  const result = save();
  if (!result.ok) localChangeNotice(store, 'Preferences couldn’t be saved.', result.error, save);
  return result;
}

export function writePreferences(
  local: LocalStore, change: PrefsChange, publish: (prefs: Prefs) => void,
): Result<void> {
  let saved: Result<Record<string, unknown>>;
  try {
    saved = editLocal(local, 'prefs', (value) => updatedPrefs(value, change));
  } catch (error) {
    return failedWith('The local preferences could not be saved', error);
  }
  if (!saved.ok) return saved;
  publish(prefsFrom(saved.value));
  return ok(undefined);
}

/** Another Store changed preferences. Its conversations arrive through `conversations.watch`. */
export function reloadPreferences(read: () => Prefs, get: () => State, publish: (state: State) => void): void {
  const prefs = read();
  const state = get();
  const model = prefs.model && state.models.some((entry) => entry.id === prefs.model) ? prefs.model : state.model;
  publish({ ...state, prefs, model });
}
