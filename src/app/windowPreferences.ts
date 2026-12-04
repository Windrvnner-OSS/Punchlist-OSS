import { z } from 'zod';
import { scopedEntry } from './catalogPolicy';
import { scopeOfKey } from './conversations';
import type { CatalogRequest } from './dispatchCatalog';
import { savePreferenceChange } from './localSettings';
import type { Prefs, State } from './state';
import type { Store } from './store';
import { fail, notFound, ok } from '../domain/result';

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
  if ('railGroup' in patch) {
    return { railOpen: { ...current.railOpen, [patch.railGroup]: patch.expanded } };
  }
  if ('column' in patch) return { hideCols: { ...current.hideCols, [patch.column]: patch.hidden } };
  return patch;
}

function dismissalConversation(state: State, answerId: string, questionId: string) {
  const matches = Object.keys(state.threads).filter((key) => state.threads[key].some((message) =>
    message.id === answerId && message.role === 'ai' && message.state === 'done'));
  if (matches.length <= 1) return matches[0];
  // Deal recovery copies message ids to the recovered conversation. The question identifies its deal.
  const dealId = state.questions[questionId]?.dealId;
  if (!dealId) return undefined;
  return matches.find((key) => {
    const scope = scopeOfKey(key);
    return scope && scope.kind !== 'all' && scope.dealId === dealId;
  });
}

const preferenceActions = {
  PatchPreferences: scopedEntry(['window'], preferencePatch, async (store: Store, patch) => {
    const result = savePreferenceChange(store, (current) => applyPatch(current, patch));
    return result.ok ? ok(null) : result;
  }),
  DismissSuggestion: scopedEntry(['window'], z.strictObject({
    answerId: z.string(), questionId: z.string(),
  }), async (store: Store, { answerId, questionId }) => {
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    const conversation = dismissalConversation(store.get(), answerId, questionId);
    if (!conversation) return fail(notFound('Conversation answer not found', answerId));
    const result = await store.keepSuggested(conversation, { answer: answerId, question: questionId, putAway: true });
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
