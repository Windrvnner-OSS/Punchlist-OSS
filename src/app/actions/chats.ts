import { endingNotice } from '../../domain/answerEnding';
import type { Page } from '../../domain/page';
import { z } from 'zod';
import { samePerson } from '../../domain/names';
import { fail, notFound, ok, rejected, signedOut, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { canAddToSources } from '../citations';
import { chatNumbers, chatRows, resolveChat, type ChatRow } from '../chatRows';
import { messageTarget, targetIn, targetKey } from '../conversationMessage';
import { dealIdOf, scopeOfKey, type Scope } from '../conversationScope';
import type { Message, State } from '../state';
import { conversationVersion } from '../../domain/conversationEvent';
import type { Store } from '../store';
import { CHECKING_DELIVERY, HISTORY_ARRIVING } from '../storeConversations';
import { suggestionCheckKey } from '../suggestionCheck';
import { suggestedCards } from '../suggestedQuestion';
import { loadedDeal } from './loadedDeal';
import { dealField, pageField, paged, resolveDeal } from './reads';

function chatMessage(state: State, message: Message, scope: Scope, version = messageTarget(message).version) {
  const { id, role, at } = message;
  const reply = {
    ...chatReply(state, message, version), ...(version ? { version } : {}),
  };
  if (scope.kind !== 'finding' || !reply.attached) return { id, role, at, ...reply };
  const record = state.findings[scope.findingId];
  const finding = record?.dealId === scope.dealId ? record : undefined;
  const attached = reply.attached.map((file) => ({ ...file, canAddToSources: canAddToSources(finding, file) }));
  return { id, role, at, ...reply, attached };
}

export function chatReply(state: State, message: Message, version = messageTarget(message).version) {
  const { id, text, model, attached, sources, offer } = message;
  const notice = endingNotice(message.ending, text);
  const researchKey = targetKey({ id, version });
  const research = message.state === 'pending' ? state.activity.researching[researchKey] : message.research;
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
      const checkKey = suggestionCheckKey(key, answerId, questionId, entry.answerVersion);
      const check = state.activity.suggestionChecks[checkKey];
      return { ...entry, conversation: key, answerId, questionId, ...(check ? { check } : {}) };
    }),
  ]));
}

async function chatHistory(store: Store, key: string, person: string | undefined, restore?: string, replace?: string) {
  const port = store.services.conversations;
  if (!port?.history) return fail(rejected('Conversation version history is unavailable'));
  const history = await port.history(key, !port.loadSnapshot);
  if (!history.ok) return history;
  if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
  if (!restore) return history;
  if (store.readOnly()) return fail(signedOut('Sign in to restore a conversation version. Run login.'));
  if (restore === replace) return fail(rejected('--restore and --replace must name different versions'));
  const source = history.value.find(({ event }) => conversationVersion(event) === restore);
  const target = history.value.find(({ event }) => conversationVersion(event) === replace);
  if (!source || !target || source.message.id !== target.message.id || source.message.role !== target.message.role) {
    return fail(rejected('Pass two versions of the same message from chat history'));
  }
  // A pending version belongs to its original answer run. Restore cannot start or retry that run.
  if (source.message.state === 'pending') {
    return fail(rejected('Cannot restore a pending reply. Choose a finished version.'));
  }
  const saved = await store.saveConversationReply(key, { ...source.message, replaces: target.event }, person);
  if (!saved.ok) return saved;
  const loaded = await store.loadConversations();
  return loaded.ok ? port.history(key, !port.loadSnapshot) : loaded;
}

/** Saved entries that could not be read stay as saved and are named here, for one chat or for all. */
function damageNotice(store: Store, key?: string) {
  const all = store.conversationDamage();
  const damaged = key === undefined ? all : all.filter((entry) => entry.key === undefined || entry.key === key);
  return damaged.length ? { damaged } : {};
}

function conversationNotice(store: Store) {
  const delivery = store.services.conversations?.delivery?.();
  if (!delivery) return {};
  if (delivery.causes?.length) return { delivery, notice: HISTORY_ARRIVING };
  if (delivery.pending.length) return { delivery, notice: CHECKING_DELIVERY };
  if (delivery.incomplete) return { delivery, notice: HISTORY_ARRIVING };
  return {};
}

async function readChat(
  store: Store, key: string, person: string | undefined,
  options: { history?: boolean; restore?: string; replace?: string },
) {
  const scope = scopeOfKey(key)!;
  const dealId = dealIdOf(scope);
  if (dealId) {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
  }
  const versions = options.history || options.restore
    ? await chatHistory(store, key, person, options.restore, options.replace) : undefined;
  if (versions && !versions.ok) return versions;
  const state = store.get();
  if (!samePerson(state.user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
  const messages = state.threads[key];
  if (!messages) return fail(notFound('Chat not found. Pass a number or key from chats.', key));
  const number = chatNumbers(state, dealId ? { dealId } : 'home').get(key);
  const { kind, ...about } = scope;
  return ok({
    key, scope: kind, ...about, ...(number === undefined ? {} : { number }),
    messages: messages.map((message) => chatMessage(state, message, scope, targetIn(store, message).version)),
    suggestions: chatSuggestions(state, key),
    ...conversationNotice(store),
    ...damageNotice(store, key),
    ...(versions ? { history: versions.value.map(({ message, event, supersededBy }) => ({
      ...chatMessage(state, message, scope),
      version: conversationVersion(event), supersededBy: supersededBy.map(conversationVersion),
    })) } : {}),
  });
}

type Transcript = Extract<Awaited<ReturnType<typeof readChat>>, { ok: true }>["value"];

type ChatOptions = { chat?: string; history?: boolean; restore?: string; replace?: string };

function validHistoryRequest({ chat, history, restore, replace }: ChatOptions): boolean {
  if (!chat && (history || restore || replace)) return false;
  return !!restore === !!replace;
}

async function listChatRows(
  store: Store, person: string | undefined, { dealId, allDeals, text }: Parameters<typeof chatRows>[1], page?: number,
) {
  if (dealId) {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
  }
  if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
  const damaged = new Set(store.conversationDamage().map((entry) => entry.key));
  const rows = chatRows(store.get(), { dealId, allDeals, text })
    .map((row) => damaged.has(row.key) ? { ...row, damaged: true } : row);
  return ok({ ...paged(rows, page), ...conversationNotice(store), ...damageNotice(store) });
}

async function resolveAndReadChat(store: Store, dealId: string | undefined, chat: string,
  person: string | undefined, options: ChatOptions,
) {
  const key = resolveChat(store.get(), dealId ? { dealId } : 'home', chat);
  if (key.ok) return readChat(store, key.value, person, options);
  const delivery = store.services.conversations?.delivery?.();
  if (!delivery?.incomplete) return key;
  const cause = delivery.causes?.join('\n');
  return fail({ kind: 'unreachable', message: HISTORY_ARRIVING, ...(cause ? { cause } : {}) });
}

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
    history: z.boolean().optional().describe('Show all versions and what superseded them'),
    restore: z.string().optional().describe('Restore a version from chat history'),
    replace: z.string().optional().describe('Replace this exact version when restoring'),
    page: pageField,
  }),
  async run(store, input): Promise<Result<Page<ChatRow> | Transcript>> {
    const { deal, allDeals, text, chat, page } = input;
    if (!validHistoryRequest(input)) {
      return fail(rejected('Pass a chat for history, and use --restore and --replace together'));
    }
    const person = store.get().user?.name;
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    if (store.services.conversations?.delivery) {
      const loaded = await store.loadConversations();
      if (!loaded.ok) return loaded;
    }
    if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed. Run login.'));
    const resolved = deal === undefined ? undefined : resolveDeal(store, deal);
    if (resolved && !resolved.ok) return resolved;
    const dealId = resolved?.value.id;
    if (chat) return resolveAndReadChat(store, dealId, chat, person, input);
    return listChatRows(store, person, { dealId, allDeals: allDeals ?? false, text }, page);
  },
});
