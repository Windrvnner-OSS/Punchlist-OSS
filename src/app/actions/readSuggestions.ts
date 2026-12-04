import { samePerson } from '../../domain/names';
import { z } from 'zod';
import { fail, notFound, ok, signedOut } from '../../domain/result';
import { defineAction } from '../action';
import { dealIdOf, scopeOfKey } from '../conversationScope';
import { suggestedCards } from '../suggestedQuestion';
import { loadedDeal } from './loadedDeal';

export const ReadSuggestions = defineAction({
  name: 'ReadSuggestions',
  description: 'Read the kept suggestions for each answer in a conversation',
  confirms: false,
  input: z.strictObject({ conversation: z.string().min(1).describe('The key of the conversation') }),
  async run(store, { conversation }) {
    const scope = scopeOfKey(conversation);
    const missing = () => fail(notFound('Conversation not found', conversation));
    if (!scope) return missing();

    const person = store.get().user?.name;
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    if (!Object.hasOwn(store.get().threads, conversation)) return missing();

    const dealId = dealIdOf(scope);
    if (dealId) {
      const ready = await loadedDeal(store, dealId);
      if (!ready.ok) return ready;
    }
    const state = store.get();
    if (!samePerson(state.user?.name, person)) return fail(signedOut('Sign-in changed'));
    if (!Object.hasOwn(state.threads, conversation)) return missing();
    return ok(suggestedCards(state, conversation).kept);
  },
});
