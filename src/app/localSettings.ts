import { z } from 'zod';
import type { LocalStore } from '../ports';
import { ok, type Failure, type Result } from '../domain/result';
import type { Store } from './store';
import { DEFAULT_PREFS, type Prefs } from './state';

function validEntries<T>(value: unknown, schema: z.ZodType<T>) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [[key, parsed.data]] : [];
  }));
}

const defaults = DEFAULT_PREFS.hideCols;
const preferences = z.object({
  theme: z.enum(['system', 'light', 'dark']).catch(DEFAULT_PREFS.theme),
  model: z.string().nullable().catch(DEFAULT_PREFS.model),
  hideCols: z.object({
    priority: z.boolean().catch(defaults.priority),
    askedBy: z.boolean().catch(defaults.askedBy),
    response: z.boolean().catch(defaults.response),
    status: z.boolean().catch(defaults.status),
    respondedBy: z.boolean().catch(defaults.respondedBy),
    responded: z.boolean().catch(defaults.responded),
  }).catch(defaults),
  qaOpen: z.unknown().optional().transform((value) => validEntries(value, z.string())),
  qaSeen: z.unknown().optional().transform((value) => validEntries(value, z.string())),
  landing: z.enum(['overview', 'findings', 'checklist', 'qa']).catch(DEFAULT_PREFS.landing),
  railOpen: z.unknown().optional().transform((value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? validEntries(value, z.boolean())
      : DEFAULT_PREFS.railOpen),
});

export function prefsFrom(value: unknown) {
  const parsed = preferences.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_PREFS;
}

export function dismissedFrom(value: unknown): string[] {
  const parsed = z.array(z.string()).safeParse(value);
  return parsed.success ? parsed.data : [];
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

export function updatedPrefs(value: unknown, change: PrefsChange): Prefs {
  const prefs = prefsFrom(value);
  return { ...prefs, ...(typeof change === 'function' ? change(prefs) : change) };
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

export function savePreferenceChange(store: Store, change: PrefsChange) {
  const save = () => store.savePrefs(change);
  const result = save();
  if (!result.ok) localChangeNotice(store, 'Preferences couldn’t be saved.', result.error, save);
  return result;
}
