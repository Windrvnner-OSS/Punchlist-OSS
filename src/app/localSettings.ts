import { z } from 'zod';
import type { LocalStore } from '../ports';
import { ok, type Failure, type Result } from '../domain/result';
import type { Store } from './store';
import { DEFAULT_PREFS, type Prefs } from './state';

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

export function updatedPrefs(value: unknown, change: PrefsChange): Record<string, unknown> {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { ...raw, ...(typeof change === 'function' ? change(prefsFrom(value)) : change) };
}

/** Browser adapters already read live values. A bridged snapshot checks for concurrent edits before committing. */
export function editLocal<T>(local: LocalStore, key: string, edit: (value: unknown) => T): Result<T> {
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
