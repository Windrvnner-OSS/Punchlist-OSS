import { z } from 'zod';
import { samePerson } from '../../domain/names';
import { fail, ok, rejected, signedOut, type Result } from '../../domain/result';
import { currentRequestSignal } from '../../backend/signInToken';
import { defineAction } from '../action';
import { chatNumbers, chatRows, resolveChat } from '../chatRows';
import { answerWork } from '../conversationAnswer';
import { latestReply, retryConversation, runningReply, stopConversation } from '../conversationControls';
import { queueConversation } from '../conversationIntake';
import { convKey, newConv, scopeOfKey, type Scope } from '../conversationScope';
import type { State } from '../state';
import type { Store } from '../store';
import { chatReply, chatSuggestions } from './chats';
import { loadedDeal } from './loadedDeal';
import { GetFinding } from './readFindings';
import { GetQuestion } from './readQuestions';

export const chatScopeInput = z.strictObject({
  dealId: z.string().min(1).optional().describe('The deal to ask about'),
  question: z.string().min(1).optional().describe('The Q&A question by number or id'),
  finding: z.string().min(1).optional().describe('The finding by id'),
  allDeals: z.boolean().optional().describe('Ask across your deals from Home'),
});

const chatAttachment = z.strictObject({
  doc: z.string().min(1).describe('The document name returned by AttachChatFile'),
  docId: z.string().min(1).describe('The document id returned by AttachChatFile'),
});
const input = chatScopeInput.extend({
  message: z.string().optional().describe('The question to ask'),
  attachments: z.array(chatAttachment).optional().describe('Files from AttachChatFile, one call per file'),
  continue: z.boolean().optional().describe('Continue the latest chat in this scope'),
  chat: z.string().min(1).optional().describe('Continue a chat number from chats'),
  model: z.string().min(1).optional().describe('The model that answers; the result names it'),
  stop: z.boolean().optional().describe('Stop an answer and keep what it found'),
  retry: z.boolean().optional().describe('Retry the failed reply'),
  wait: z.boolean().optional().describe('Wait for the answer unless false'),
});
type ChatInput = z.infer<typeof input>;

export function scopeRefusal(input: ChatInput) {
  if ([input.question, input.finding, input.allDeals].filter(Boolean).length > 1) {
    return rejected('Pass just one of --all-deals, --question or --finding');
  }
  if ((input.question || input.finding) && (input.chat || input.continue)) {
    return rejected('Pass --question or --finding alone to continue its chat');
  }
  if (!!input.allDeals === !!input.dealId) {
    return rejected(input.allDeals ? 'Pass either --deal or --all-deals' : 'Pass --deal or --all-deals');
  }
}

function modelRefusal(state: State, model: string | undefined) {
  if (model === undefined) return;
  const choices = new Set(['fast', 'standard', 'thorough', ...state.models.map(({ id }) => id)]);
  if (!choices.has(model)) return rejected(`Unknown model "${model}". Choose from ${[...choices].join(', ')}.`);
}

export const chatSignIn = (message: string) => signedOut(`${message.replace(/[.!]$/, '')}. Run login.`);

function requestRefusal(state: State, input: ChatInput) {
  if (input.chat && input.continue) return rejected('Pass either -s or -c');
  if (input.stop && input.retry) return rejected('Pass either --stop or --retry');
  const unknown = modelRefusal(state, input.model);
  if (unknown) return unknown;
  if (input.stop || input.retry) {
    if (input.message !== undefined || input.model !== undefined) {
      return rejected('Use --stop or --retry without a message or -m');
    }
    if (input.attachments !== undefined) return rejected('Use --stop or --retry without attachments');
  } else if (!input.message?.trim()) return rejected('Pass a question to ask');
  return scopeRefusal(input);
}

export async function scopeFor(store: Store, input: ChatInput): Promise<Result<Scope>> {
  const { dealId, question, finding } = input;
  if (dealId) {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    if (question) {
      const found = await GetQuestion.run(store, { deal: dealId, question });
      return found.ok ? ok({ kind: 'question', dealId, questionId: found.value.id }) : found;
    }
    if (finding) {
      const found = await GetFinding.run(store, { deal: dealId, finding });
      return found.ok ? ok({ kind: 'finding', dealId, findingId: found.value.id }) : found;
    }
  }
  return numberedScope(store, input);
}

function numberedScope(store: Store, input: ChatInput): Result<Scope> {
  const { dealId, chat } = input;
  const base = dealId ? { kind: 'deal' as const, dealId } : { kind: 'all' as const };
  const state = store.get();
  if (chat) return selectedScope(state, dealId, chat);
  const continues = input.continue || input.stop || input.retry;
  if (continues) {
    const latest = chatRows(state, { dealId, allDeals: false }).find((row) => row.scope === base.kind);
    if (latest) return ok(scopeOfKey(latest.key)!);
  }
  return ok({ ...base, conv: newConv() });
}

function selectedScope(state: State, dealId: string | undefined, chat: string): Result<Scope> {
  const resolved = resolveChat(state, dealId ? { dealId } : 'home', chat);
  if (!resolved.ok) return resolved;
  const scope = scopeOfKey(resolved.value);
  if (scope?.kind === 'all' && !dealId) return ok(scope);
  if (scope?.kind === 'deal' && scope.dealId === dealId) return ok(scope);
  return fail(rejected('Pass a chat number in this scope from chats'));
}

function replyResult(store: Store, scope: Scope, messageId: string) {
  const state = store.get();
  const key = convKey(scope);
  const message = state.threads[key]?.find((message) => message.id === messageId);
  if (!message) return fail(rejected('This conversation answer is unavailable'));
  const home = scope.kind === 'all' ? 'home' : { dealId: scope.dealId };
  const number = chatNumbers(state, home).get(key);
  const reply = chatReply(state, message);
  const id = message.id;
  return ok({
    chat: { key, ...(number === undefined ? {} : { number }) },
    ...reply, messageId: id, sources: reply.sources ?? [],
    suggestions: chatSuggestions(state, key)[id] ?? [],
  });
}

function noControlTarget(scope: Scope, input: ChatInput, message: string) {
  const numbered = scope.kind === 'all' || scope.kind === 'deal';
  const hint = numbered && !input.chat ? '. Use -s with a chat number from chats.' : '';
  return fail(rejected(message + hint));
}

async function controlReply(store: Store, scope: Scope, input: ChatInput) {
  const key = convKey(scope);
  if (input.stop) {
    const messageId = runningReply(store, key);
    if (!messageId) return noControlTarget(scope, input, 'No answer is running');
    const work = answerWork(store, key, messageId);
    const result = await stopConversation(store, key, messageId);
    if (!result.ok) return result;
    const saved = await work;
    if (saved && !saved.ok) return saved;
    return replyResult(store, scope, messageId);
  }
  const target = latestReply(store, key);
  if (target?.state !== 'failed') return noControlTarget(scope, input, 'There is no failed reply to retry');
  const result = await retryConversation(store, key, target.messageId, undefined, input.wait !== false);
  return result.ok ? replyResult(store, scope, target.messageId) : result;
}

/**
 * #2009: a chat that waits for its answer ends the answer, as Stop does (`ai.stop`, which answers from what the agent
 * has found), when its request ends: its caller's connection closes or the host starts to close. Returns the release.
 */
function stopWithRequest(store: Store, key: string, messageId: string): () => void {
  const request = currentRequestSignal();
  if (!request) return () => undefined;
  const stop = () => void stopConversation(store, key, messageId);
  if (request.aborted) stop();
  request.addEventListener('abort', stop, { once: true });
  return () => request.removeEventListener('abort', stop);
}

async function submitReply(store: Store, scope: Scope, input: ChatInput, live: () => boolean) {
  const text = input.message!;
  const { attachments, model } = input;
  const accepted = await queueConversation(store, { scope, text, model, attachments }, false, live);
  if (!accepted.ok) return accepted;
  if (input.wait !== false) {
    const { key, messageId } = accepted.value.receipt;
    const saved = await accepted.value.done.finally(stopWithRequest(store, key, messageId));
    if (!saved.ok) return saved;
  }
  if (!live()) return fail(signedOut('Sign-in changed. Run login.'));
  return replyResult(store, scope, accepted.value.receipt.messageId);
}

export const Chat = defineAction({
  name: 'Chat',
  description: 'Ask in a saved chat or stop or retry an answer. ' +
    'Call AttachChatFile once per file and pass the results to ask.',
  confirms: false,
  input,
  async run(store, input) {
    const actor = store.get().user?.name;
    const live = () => !store.quiescing && samePerson(store.get().user?.name, actor);
    if (!actor || store.readOnly()) return fail(signedOut('Sign in to ask a question. Run login.'));
    const refused = requestRefusal(store.get(), input);
    if (refused) return fail(refused);
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    const scope = await scopeFor(store, input);
    if (!scope.ok) return scope;
    if (!live() || store.readOnly()) return fail(signedOut('Sign-in changed. Run login.'));
    if (input.stop || input.retry) {
      const result = await controlReply(store, scope.value, input);
      return live() ? result : fail(signedOut('Sign-in changed. Run login.'));
    }
    return submitReply(store, scope.value, input, live);
  },
});
