import { endingNotice } from '../../domain/answerEnding';
import type { Page } from '../../domain/page';
import { z } from 'zod';
import { samePerson } from '../../domain/names';
import { fail, notFound, ok, signedOut, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { canAddToSources } from '../citations';
import { chatNumbers, chatRows, resolveChat, type ChatRow } from '../chatRows';
import { dealIdOf, scopeOfKey, type Scope } from '../conversationScope';
import type { Message, State } from '../state';
import type { Store } from '../store';
import { suggestionCheckKey } from '../suggestionCheck';
import { suggestedCards } from '../suggestedQuestion';
import { loadedDeal } from './loadedDeal';
import { dealField, pageField, paged, resolveDeal } from './reads';

function chatMessage(state: State, message: Message, scope: Scope) {
  const { id, role, at } = message;
  const reply = chatReply(state, message);
  if (scope.kind !== 'finding' || !reply.attached) return { id, role, at, ...reply };
  const record = state.findings[scope.findingId];
  const finding = record?.dealId === scope.dealId ? record : undefined;
  const attached = reply.attached.map((file) => ({ ...file, canAddToSources: canAddToSources(finding, file) }));
  return { id, role, at, ...reply, attached };
}

export function chatReply(state: State, message: Message) {
  const { id, text, model, attached, sources, offer } = message;
  const notice = endingNotice(message.ending, text);
  const research = message.state === 'pending' ? state.activity.researching[id] : message.research;
  const waitingForSignIn = message.state === 'pending' && state.signin?.out === true;
  return {
    text, state: message.state === 'pending' ? 'answering' as const : message.state,
    ...(message.ending && message.ending !== 'answered' ? { ending: message.ending } : {}),
    ...(notice ? { notice } : {}),
    ...(message.notes ? { notes: message.notes } : {}),
    ...(model ? { model } : {}),
    ...(attached ? { attached } : {}),
    ...(sources ? { sources } : {}),
    ...(research ? { research } : {}),
    ...(waitingForSignIn ? { waitingForSignIn: true as const } : {}),
    ...(offer ? { offer } : {}),
  };
}

export function chatSuggestions(state: State, key: string) {
  return Object.fromEntries(Object.entries(suggestedCards(state, key).kept).map(([answerId, entries]) => [
    answerId, entries.map((entry) => {
      const questionId = entry.question;
      const check = state.activity.suggestionChecks[suggestionCheckKey(key, answerId, questionId)];
      return { ...entry, conversation: key, answerId, questionId, ...(check ? { check } : {}) };
    }),
  ]));
}

async function readChat(store: Store, key: string, person: string | undefined) {
  const scope = scopeOfKey(key)!;
  const dealId = dealIdOf(scope);
  if (dealId) {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
  }
  const state = store.get();
  if (!samePerson(state.user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
  const messages = state.threads[key];
  if (!messages) return fail(notFound('Chat not found. Pass a number or key from chats.', key));
  const number = chatNumbers(state, dealId ? { dealId } : 'home').get(key);
  const { kind, ...about } = scope;
  return ok({
    key, scope: kind, ...about, ...(number === undefined ? {} : { number }),
    messages: messages.map((message) => chatMessage(state, message, scope)),
    suggestions: chatSuggestions(state, key),
  });
}

type Transcript = Extract<Awaited<ReturnType<typeof readChat>>, { ok: true }>["value"];

export const Chats = defineAction({
  name: 'Chats',
  description: 'List saved chats or read a chat with its replies, research and suggestions. ' +
    'Numbers follow creation order and may change when chats arrive from another PC. The key is permanent.',
  confirms: false,
  input: z.strictObject({
    deal: dealField.optional(),
    allDeals: z.boolean().optional().describe('List chats across all deals and Home'),
    text: z.string().optional().describe('A phrase from a word start in one chat message'),
    chat: z.string().min(1).optional().describe('The chat number or key to read'),
    page: pageField,
  }),
  async run(store, { deal, allDeals, text, chat, page }): Promise<Result<Page<ChatRow> | Transcript>> {
    const person = store.get().user?.name;
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
    const resolved = deal === undefined ? undefined : resolveDeal(store, deal);
    if (resolved && !resolved.ok) return resolved;
    const dealId = resolved?.value.id;
    if (chat) {
      const key = resolveChat(store.get(), dealId ? { dealId } : 'home', chat);
      return key.ok ? readChat(store, key.value, person) : key;
    }
    if (dealId) {
      const ready = await loadedDeal(store, dealId);
      if (!ready.ok) return ready;
    }
    if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
    return ok(paged(chatRows(store.get(), { dealId, allDeals: allDeals ?? false, text }), page));
  },
});
