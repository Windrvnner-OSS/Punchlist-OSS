/**
 * Rules for a conversation's list of messages that both the store and the conversation screens rely on, and where a
 * window keeps conversations when nothing else does. Kept apart from conversations.ts so the store can use them without
 * importing the screens' code.
 */
import { editLocal } from './localSettings';
import { z } from 'zod';
import type { Message } from './state';
import { Source } from '../domain/model';
import { FINDING_LINKS, withoutMarkers } from '../domain/cite';
import type { ConversationStore, KeptMessage, LocalStore } from '../ports';
import { modelThreadSchema } from '../ports/modelThread';
import { fail, ok } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { groupSuggestionPairs, missingCopiedFact, sameSuggestionPair, suggestionPair } from '../domain/suggestionPair';

/** Answer text for a response or question, with finding links as words and citation markers removed. */
export const withoutFindingLinks = (text: string) => text.replace(FINDING_LINKS, '$1');
export const answerText = (message: Message) =>
  withoutMarkers(withoutFindingLinks(message.text), message.sources?.length ?? 0);

/** The texts of a conversation's answers as they leave it, which a suggested question's response may already be. */
export const answeredTexts = (list: readonly Message[]) => new Set(list.map(answerText));

/** The exchanges in thread order, including a final question whose answer has yet to appear. */
export function displayPairs(thread: readonly Message[]): [Message, Message | undefined][] {
  const pairs: [Message, Message | undefined][] = [];
  for (let i = 0; i < thread.length; i += 2) {
    pairs.push([thread[i], thread[i + 1]]);
  }
  return pairs;
}

/** The id given to the stand-in answer of a question whose answer never arrived (see `paired`). */
export const unanswered = (questionId: string) => `${questionId}~unanswered`;
const isStandIn = (m: Message) => m.id.endsWith('~unanswered');

/**
 * The messages as question-and-answer pairs, in order: every question is followed by exactly one answer. Screens pair
 * messages by position, so this must hold even when the list was put together from several PCs:
 *  - a question with no answer (asked on a PC that closed before the answer came) gets a failed stand-in answer, which
 *    the person can retry. Its id comes from the question's, so every PC makes the same one and it is kept only once;
 *  - a question with more than one answer keeps one: one still being worked on here, else the latest finished one; a
 *    failed stand-in gives way to any real answer;
 *  - an answer with no question before it is left out of the list (it stays in the person's files).
 */
export function paired(list: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < list.length; ) {
    const q = list[i];
    if (q.role !== 'me') { i++; continue; }
    const answers: Message[] = [];
    let j = i + 1; while (j < list.length && list[j].role === 'ai') answers.push(list[j++]);
    const real = answers.filter((a) => !(isStandIn(a) && a.state === 'failed'));
    const one = real.find((a) => a.state === 'pending') ?? [...real].reverse().find((a) => a.state === 'done') ?? real[real.length - 1]
      ?? answers[0] ?? { id: unanswered(q.id), role: 'ai' as const, text: '', state: 'failed' as const, at: q.at };
    out.push(q, one); i = j;
  }
  return out;
}


/** #1739: A reply retains its question even when timestamps tie across turns. */
function linkedReplies(messages: Message[]): Message[] {
  const replies = new Map<string, Message[]>();
  const ordered: Message[] = [];
  for (const message of messages) {
    if (message.role === 'ai' && message.replyTo) {
      const group = replies.get(message.replyTo);
      if (group) group.push(message);
      else replies.set(message.replyTo, [message]);
    } else ordered.push(message);
  }
  return ordered.flatMap((message) => [message, ...(replies.get(message.id) ?? [])]);
}

/**
 * One conversation as kept (`kept`) and as this window holds it (`here`), merged by message id. A kept message stands
 * unless the kept copy is not answered and this window has it waiting for its answer, or answered (a retry whose saving
 * failed); a finished answer is never replaced by one that is not. A message only this window has stays. Returns the
 * messages in order, as pairs, and whether this window holds a finished message the kept copy lacks, or a stand-in answer
 * was added: then it is kept.
 */
export function merged(kept: Message[], here: Message[]): { list: Message[]; unkept: boolean } {
  const known = new Map(kept.map((m) => [m.id, m])); const out = new Map(known); let unkept = false;
  for (const m of here) {
    const k = known.get(m.id);
    if (!k || (k.state !== 'done' && (m.state === 'pending' || m.state === 'done'))) { out.set(m.id, m); if (m.state !== 'pending') unkept = true; }
  }
  const order = (m: Message) => here.findIndex((x) => x.id === m.id);
  const sorted = [...out.values()].sort((left, right) => {
    if (left.at !== right.at) return left.at < right.at ? -1 : 1;
    if (left.role !== right.role) return left.role === 'me' ? -1 : 1;
    return order(left) - order(right);
  });
  const list = paired(linkedReplies(sorted));
  return { list, unkept: unkept || list.some((m) => !out.has(m.id)) };
}

/** what the chat agent did for an answer, as it is kept with the answer */
const Research = z.object({ steps: z.array(z.object({ kind: z.enum(['search', 'read', 'stop']), text: z.string(), result: z.string(), done: z.boolean(), found: z.array(z.object({ where: z.string(), quote: z.string() })).optional() })), ms: z.number(), read: z.object({ docs: z.number(), of: z.number() }).optional() });
// Drop a bad handle list while keeping the saved chat.
const ListedHandles = modelThreadSchema.shape.listedHandles.catch(undefined);

/**
 * the model service's conversation an answer left, as it is kept with the answer. A thread kept before it named its
 * opened documents (it named them by label, as `tags`) still loads, without `opened`: the app then carries on from
 * the history text instead (`carriedThread`), so no saved conversation is lost (#1162)
 */
const Thread = modelThreadSchema.extend({
  id: z.string().min(1),
  opened: modelThreadSchema.shape.opened.optional(),
  listedHandles: ListedHandles,
});
/** the thread to carry on: the last answer's, unless it was kept without `opened`, which is no thread (#1162) */
export function carriedThread(prior: readonly Pick<KeptMessage, 'role' | 'state' | 'thread'>[]) {
  const last = [...prior].reverse().find((m) => m.role === 'ai' && m.state === 'done' && m.thread)?.thread;
  if (!last || !Array.isArray(last.opened)) return undefined;
  // The shared conversation log can supply a thread that bypassed the local schema.
  const { listedHandles, ...thread } = last;
  const handles = ListedHandles.parse(listedHandles);
  return handles ? { ...thread, listedHandles: handles } : thread;
}
/** the action offered under an answer (#1054), as it is kept with the answer */
const Offer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('newDeal') }),
  z.object({ kind: z.literal('page'), dealId: z.string(), page: z.enum(['overview', 'findings', 'checklist', 'qa']) }),
  z.object({ kind: z.literal('unresolved'), dealId: z.string() }),
  z.object({ kind: z.literal('question'), text: z.string() }),
]);
const Kept = z.object({
  id: z.string(),
  role: z.enum(['me', 'ai']),
  text: z.string(),
  sources: z.array(Source).optional(),
  state: z.enum(['done', 'pending', 'failed']),
  at: z.string(),
  attached: z.array(z.object({ doc: z.string(), docId: z.string().min(1) })).optional(),
  research: Research.optional(),
  thread: Thread.optional(),
  model: z.string().optional(),
  replyTo: z.string().optional(),
  offer: Offer.optional(),
});
const SUGGESTIONS_KEY = 'threadsSuggested';
const SuggestionFacts = z.array(z.unknown().transform(decodeSuggested)).catch([])
  .transform((facts) => facts.filter((fact) => fact !== null));
const KeptSuggestions = z.record(z.string(), SuggestionFacts).catch({});

function localSuggestionPair(pair: SuggestedEntry[]) {
  // The local store has one write order, with the newest fact at the end.
  const newestFirst = [...pair].reverse();
  return suggestionPair(pair[0], (matches) => newestFirst.find(matches));
}

function existingLocalSuggestion(entries: SuggestedEntry[], fact: SuggestedEntry) {
  const pair = entries.filter((entry) => sameSuggestionPair(entry, fact));
  if (pair.length) return localSuggestionPair(pair);
}

function readLocalSuggestions(local: LocalStore) {
  const facts = KeptSuggestions.parse(local.read(SUGGESTIONS_KEY));
  return Object.fromEntries(Object.entries(facts).map(([key, entries]) => {
    return [key, groupSuggestionPairs(entries, (entry) => entry).map(localSuggestionPair)];
  }));
}

/**
 * Conversations kept in the window's local store, for a Store given no ConversationStore (the browser demo). A save adds
 * messages to a conversation by id and never writes the whole set back, so two windows asking in one conversation each
 * keep their messages. An answer still waiting is kept too, so another window shows it waiting. A finished answer is
 * never written over by a copy that is not (a window still showing another window's answer as waiting), so one window
 * cannot take back another's answer. One damaged conversation does not cost the others.
 */
export function localConversations(local: LocalStore): ConversationStore {
  const read = (raw: unknown): Record<string, KeptMessage[]> => {
    const out: Record<string, KeptMessage[]> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [key, list] of Object.entries(raw)) { const t = z.array(Kept).safeParse(list); if (t.success) out[key] = t.data as KeptMessage[]; }
    return out;
  };
  return {
    async load() {
      return ok(read(local.read('threads')));
    },
    async save(key, messages) {
      const saved = editLocal(local, 'threads', (raw) => {
        const all = read(raw);
        const byId = new Map((all[key] ?? []).map((message) => [message.id, message]));
        for (const message of messages) {
          if (byId.get(message.id)?.state !== 'done' || message.state === 'done') byId.set(message.id, message);
        }
        return { ...all, [key]: [...byId.values()] };
      });
      return saved.ok ? ok(undefined) : saved;
    },
    async loadSuggested() {
      return ok(readLocalSuggestions(local));
    },
    async saveSuggested(key, entry, mode) {
      const fact = decodeSuggested(entry);
      if (!fact) return fail({ kind: 'failed', message: 'The conversation suggestion could not be read.' });
      let existing: SuggestedEntry | undefined;
      const saved = editLocal(local, SUGGESTIONS_KEY, (raw) => {
        const all = KeptSuggestions.parse(raw);
        const entries = all[key] ?? [];
        const current = mode === 'copy' ? existingLocalSuggestion(entries, fact) : undefined;
        if (current && !missingCopiedFact(current, fact)) {
          existing = current;
          return raw;
        }
        return { ...all, [key]: [...entries, fact] };
      });
      if (existing) return { ...ok(undefined), existing };
      return saved.ok ? ok(undefined) : saved;
    },
    ...(local.watch ? {
      watch: (onChange: () => void) => local.watch!((key) => {
        if (key === 'threads' || key === SUGGESTIONS_KEY) onChange();
      }),
    } : {}),
  };
}
