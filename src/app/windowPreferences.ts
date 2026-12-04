import { z } from 'zod';
import { scopedEntry } from './catalogPolicy';
import type { CatalogRequest } from './dispatchCatalog';
import { savePreferenceChange } from './localSettings';
import type { Prefs } from './state';
import type { Store } from './store';
import { fail, notFound, ok } from '../domain/result';

const qaSelection = z.strictObject({ dealId: z.string(), questionId: z.string().nullable() });
const preferencePatch = z.union([
  qaSelection,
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

function applyPatch(current: Prefs, patch: Exclude<PreferencePatch, { dealId: string }>): Partial<Prefs> {
  if ('railGroup' in patch) {
    return { railOpen: { ...current.railOpen, [patch.railGroup]: patch.expanded } };
  }
  if ('column' in patch) return { hideCols: { ...current.hideCols, [patch.column]: patch.hidden } };
  return patch;
}

export function qaSelectionPatch({ qaOpen }: Prefs, dealId: string, questionId: string | null): Partial<Prefs> {
  const next = { ...qaOpen };
  if (questionId) next[dealId] = questionId;
  else delete next[dealId];
  return { qaOpen: next };
}

const selectionIntents = new WeakMap<Store, Map<string, symbol>>();

function saveQaSelection(store: Store, { dealId, questionId }: z.output<typeof qaSelection>) {
  const valid = () => questionId === null || store.get().questions[questionId]?.dealId === dealId;
  if (!valid()) return fail(notFound('Question not found', questionId ?? undefined));
  const intents = selectionIntents.get(store) ?? new Map<string, symbol>();
  selectionIntents.set(store, intents);
  const intent = Symbol();
  intents.set(dealId, intent);
  if ((store.get().prefs.qaOpen[dealId] ?? null) === questionId) return ok(undefined);
  return savePreferenceChange(store, (current) => qaSelectionPatch(current, dealId, questionId),
    () => intents.get(dealId) === intent && valid());
}

const preferenceActions = {
  PatchPreferences: scopedEntry(['window'], preferencePatch, async (store: Store, patch) => {
    const result = 'dealId' in patch ? saveQaSelection(store, patch)
      : savePreferenceChange(store, (current) => applyPatch(current, patch));
    return result.ok ? ok(null) : result;
  }),
};

export type PreferenceRequest = { name: 'PatchPreferences'; input: PreferencePatch };

export function dispatchPreferences(store: Store, request: CatalogRequest) {
  if (request.name === 'PatchPreferences') {
    return preferenceActions.PatchPreferences('window', store, request.input);
  }
}
