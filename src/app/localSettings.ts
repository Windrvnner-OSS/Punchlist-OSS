import { z } from 'zod';
import type { LocalStore } from '../ports';
import { DEFAULT_PREFS } from './state';

const defaults = DEFAULT_PREFS.hideCols;
const preferences = z.object({
  theme: z.enum(['system', 'light', 'dark']),
  model: z.string().nullable(),
  hideCols: z.object({
    priority: z.boolean().default(defaults.priority),
    askedBy: z.boolean().default(defaults.askedBy),
    response: z.boolean().default(defaults.response),
    status: z.boolean().default(defaults.status),
    respondedBy: z.boolean().default(defaults.respondedBy),
    responded: z.boolean().default(defaults.responded),
  }).default(defaults),
  qaOpen: z.record(z.string(), z.string()).default({}),
  qaSeen: z.record(z.string(), z.string()).default({}),
  landing: z.enum(['overview', 'findings', 'checklist', 'qa']).default(DEFAULT_PREFS.landing),
  railOpen: z.record(z.string(), z.boolean()).default(DEFAULT_PREFS.railOpen),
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

/** Browser adapters already read live values. A bridged snapshot checks for concurrent edits before committing. */
export function editLocal<T>(local: LocalStore, key: string, edit: (value: unknown) => T): T {
  if (local.update) {
    const saved = local.update(key, edit);
    return saved.ok ? saved.value : edit(local.read(key));
  }
  const next = edit(local.read(key));
  local.write(key, next);
  return next;
}
