import { z } from 'zod';
import { scopedEntry } from './catalogPolicy';
import type { CatalogRequest } from './dispatchCatalog';
import { localChangeNotice, type PrefsChange } from './localSettings';
import type { Prefs } from './state';
import type { Store } from './store';
import { ok } from '../domain/result';

const preferencePatch = z.union([
  z.strictObject({ theme: z.enum(['system', 'light', 'dark']) }),
  z.strictObject({ landing: z.enum(['overview', 'findings', 'checklist', 'qa']) }),
  z.strictObject({ model: z.string().nullable() }),
  z.strictObject({ railGroup: z.string(), expanded: z.boolean() }),
  z.strictObject({
    column: z.enum(['priority', 'askedBy', 'response', 'status', 'respondedBy', 'responded']),
    hidden: z.boolean(),
  }),
]);

export type PreferencePatch = z.infer<typeof preferencePatch>;

function applyPatch(current: Prefs, patch: PreferencePatch): Partial<Prefs> {
  if ('railGroup' in patch) return { railOpen: { ...current.railOpen, [patch.railGroup]: patch.expanded } };
  if ('column' in patch) return { hideCols: { ...current.hideCols, [patch.column]: patch.hidden } };
  return patch;
}

export function savePreferenceChange(store: Store, change: PrefsChange) {
  const save = () => store.savePrefs(change);
  const result = save();
  if (!result.ok) localChangeNotice(store, 'Preferences couldn’t be saved.', result.error, save);
  return result;
}

const preferenceActions = {
  PatchPreferences: scopedEntry(['window'], preferencePatch, async (store: Store, patch) => {
    const result = savePreferenceChange(store, (current) => applyPatch(current, patch));
    return result.ok ? ok(null) : result;
  }),
  DismissSuggestion: scopedEntry(['window'], z.strictObject({
    answerId: z.string(), questionId: z.string(),
  }), async (store: Store, { answerId, questionId }) => {
    const result = store.putAway(answerId, questionId);
    return result.ok ? ok(null) : result;
  }),
};

export type PreferenceRequest =
  | { name: 'PatchPreferences'; input: PreferencePatch }
  | { name: 'DismissSuggestion'; input: { answerId: string; questionId: string } };

export function dispatchPreferences(store: Store, request: CatalogRequest) {
  if (request.name === 'PatchPreferences' || request.name === 'DismissSuggestion') {
    return preferenceActions[request.name]('window', store, request.input);
  }
}
