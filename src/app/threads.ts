/**
 * Merge stored and in-memory conversations. If no conversation port is supplied, keep them in local storage.
 */
import { ANSWER_ENDINGS } from '../domain/answerEnding';
import { editLocal, retainUnreadable } from './localSettings';
import { z } from 'zod';
import type { Message } from './state';
import { Source } from '../domain/model';
import { citedFromModel, FINDING_LINKS } from '../domain/cite';
import { plainCited } from '../domain/citedValue';
import type { ConversationStore, KeptMessage, LocalStore } from '../ports';
import { isDeepStrictEqual } from 'node:util';
import type { ConversationDamage, ConversationEvent } from '../ports/conversations';
import { modelThreadSchema } from '../ports/modelThread';
import { errorText, fail, ok, settled } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { noted } from '../ports/errorNotes';
import type { LocalEdit } from '../ports/local';
import { groupSuggestionPairs, missingCopiedFact, sameSuggestionPair, suggestionPair } from '../domain/suggestionPair';

export async function readConversationParts(port: ConversationStore) {
  const loadSnapshot = port.loadSnapshot?.bind(port);
  if (loadSnapshot) {
    const snapshot = await settled(loadSnapshot);
    if (!snapshot.ok) return [snapshot, snapshot] as const;
    return [ok(snapshot.value.threads), ok(snapshot.value.suggestions)] as const;
  }
  return Promise.all([
    settled(() => port.load()), settled(() => port.loadSuggested()),
  ]);
}


/** Answer text for a response or question, with finding links as words and citation markers removed. */
export const withoutFindingLinks = (text: string) => text.replace(FINDING_LINKS, '$1');
export function answerText(message: Message): string {
  const text = withoutFindingLinks(message.text);
  return message.role === 'ai' ? plainCited(citedFromModel(text, message.sources?.length ?? 0)) : text;
}

/** The texts of a conversation's answers as they leave it, which a suggested question's response may already be. */
export const answeredTexts = (list: readonly Message[]) =>
  new Set(list.filter(({ state }) => state === 'done').map(answerText));

/** The id given to the stand-in answer of a question whose answer never arrived (see `paired`). */
export const unanswered = (questionId: string) => `${questionId}~unanswered`;
const isStandIn = (m: Message) => m.id.endsWith('~unanswered');

/**
 * The messages as question-and-answer pairs, in order: every question is followed by exactly one answer. Retry pairs
 * messages by position, so this must hold even when the list was put together from several PCs:
 *  - a question with no answer (asked on a PC that closed before the answer came) gets a failed stand-in answer, which
 *    the person can retry. Its id comes from the question's, so every PC makes the same one and it is kept only once;
 *  - a question with more than one answer keeps one: one still being worked on here, else the latest finished one; a
 *    failed stand-in gives way to any real answer;
 *  - an answer with no question before it is left out of the list (it stays in the person's files).
 */
function paired(list: Message[]): Message[] {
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
function linkedReplies(messages: Message[], questions?: Set<string>): Message[] {
  const replies = new Map<string, Message[]>();
  const ordered: Message[] = [];
  for (const message of messages) {
    if (message.role === 'ai' && message.replyTo && (!questions || questions.has(message.replyTo))) {
      const group = replies.get(message.replyTo);
      if (group) group.push(message);
      else replies.set(message.replyTo, [message]);
    } else ordered.push(message);
  }
  const placed = new Set<string>();
  return ordered.flatMap((message) => {
    if (message.role !== 'me' || placed.has(message.id)) return [message];
    placed.add(message.id);
    return [message, ...(replies.get(message.id) ?? [])];
  });
}

/** Sealed replay already orders and supersedes versions. Keep sibling replies together without deduplicating them. */
function eventKey(event: ConversationEvent) {
  return JSON.stringify([event.id, event.digest]);
}

export function sameMessageContent(left: Message, right: Message) {
  const content = ({ event: _event, replaces: _replaces, contextEvents: _context, ...message }: Message) =>
    message;
  return isDeepStrictEqual(content(left), content(right));
}

export function versionedMessages(
  saved: Message[], unsaved: Message[] = [],
  eventOf: (message: Message) => ConversationEvent | undefined = (message) => message.event,
): Message[] {
  const known = new Map(saved.flatMap((message) => message.event ? [[eventKey(message.event), message] as const] : []));
  const newMessages = unsaved.filter((message) => {
    const event = eventOf(message);
    const previous = event && known.get(eventKey(event));
    return !previous || !sameMessageContent(previous, message);
  });
  const all = [...saved, ...newMessages];
  const questions = new Set(all.filter(({ role }) => role === 'me').map(({ id }) => id));
  return linkedReplies(all, questions);
}

/**
 * One conversation as kept (`kept`) and as this Store holds it (`here`), merged by message id. A kept message stands
 * unless the kept copy is not answered and this Store has it waiting for its answer, or answered (a retry whose saving
 * failed); a finished answer is never replaced by one that is not. A message only this Store has stays. Returns the
 * messages in order, as pairs, and whether this Store holds a finished message the kept copy lacks, or a stand-in
 * answer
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

export function transcriptEvents(
  messages: readonly Message[], eventOf: (message: Message) => ConversationEvent | undefined,
): ConversationEvent[] | undefined {
  const events: ConversationEvent[] = [];
  for (const message of messages) {
    if (message.state !== 'done') continue;
    const event = eventOf(message);
    if (!event) return;
    events.push(event);
  }
  return events;
}

/** A kept model thread is reusable only if it represents every verified version in the transcript. */
export function versionedModelThread(
  messages: Message[], eventOf: (message: Message) => ConversationEvent | undefined,
) {
  const last = [...messages].reverse().find((message) => message.state === 'done');
  if (last?.role !== 'ai' || !last.contextEvents) return;
  const events = transcriptEvents(messages.filter((message) => message !== last), eventOf);
  if (!events || events.length !== last.contextEvents.length) return;
  const matches = events.every((event, index) => {
    const previous = last.contextEvents![index];
    return event.id === previous.id && event.digest === previous.digest;
  });
  if (matches) return carriedThread([last]);
}

/** what the chat agent did for an answer, as it is kept with the answer */
const Research = z.object({ steps: z.array(z.object({ kind: z.enum(['search', 'read', 'stop']), text: z.string(), result: z.string(), done: z.boolean(), found: z.array(z.object({ where: z.string(), quote: z.string() })).optional() })), ms: z.number(), read: z.object({ docs: z.number(), of: z.number() }).optional() });
// Drop a bad handle list while keeping the saved chat.
const ListedHandles = modelThreadSchema.shape.listedHandles.catch(undefined);

/** The model service's conversation an answer left, as it is kept with the answer. */
const Thread = modelThreadSchema.extend({
  id: z.string().min(1),
  listedHandles: ListedHandles,
});
/** The thread to carry on, from the last answer that kept one. */
export function carriedThread(prior: readonly Pick<KeptMessage, 'role' | 'state' | 'thread'>[]) {
  const last = [...prior].reverse().find((m) => m.role === 'ai' && m.state === 'done' && m.thread)?.thread;
  if (!last) return undefined;
  // The shared conversation log can supply a thread that bypassed the local schema.
  const { listedHandles, ...thread } = last;
  const handles = ListedHandles.parse(listedHandles);
  return handles ? { ...thread, listedHandles: handles } : thread;
}
/** the action offered under an answer (#1054), as it is kept with the answer */
const Offer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('page'), dealId: z.string(), page: z.enum(['overview', 'findings', 'checklist', 'qa']) }),
  z.object({ kind: z.literal('unresolved'), dealId: z.string() }),
  z.object({ kind: z.literal('question'), text: z.string() }),
]);
const Kept = z.object({
  id: z.string(),
  role: z.enum(['me', 'ai']),
  text: z.string(),
  ending: z.enum(ANSWER_ENDINGS).optional(),
  notes: z.string().optional(),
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

const conversationMap = (raw: unknown): raw is Record<string, unknown> =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw);

function editableConversationMap(raw: unknown, retain: Parameters<LocalEdit<unknown>>[1], label: string) {
  if (conversationMap(raw)) return raw;
  if (raw != null) retainUnreadable(retain, `The saved ${label} are not a map`);
  return {};
}

function conversationSlots(all: Record<string, unknown>, key: string, retain: Parameters<LocalEdit<unknown>>[1]) {
  const slots = Object.hasOwn(all, key) ? all[key] : [];
  if (Array.isArray(slots)) return slots;
  retainUnreadable(retain, `The saved conversation ${key} is not a list`);
  return [];
}

/** The fields of a saved slot this build does not know, so an update of the message leaves them in place. */
function unknownFields(slot: unknown): Record<string, unknown> {
  if (!conversationMap(slot)) return {};
  return Object.fromEntries(Object.entries(slot).filter(([name]) => !Object.hasOwn(Kept.shape, name)));
}

function mergeLocalMessages(slots: unknown[], messages: KeptMessage[]): unknown[] {
  const next = [...slots];
  const index = new Map<string, { at: number; state: KeptMessage['state'] }>();
  for (const [at, slot] of slots.entries()) {
    const parsed = Kept.safeParse(slot);
    if (parsed.success) index.set(parsed.data.id, { at, state: parsed.data.state });
  }
  for (const message of messages) {
    const prior = index.get(message.id);
    if (prior?.state === 'done' && message.state !== 'done') continue;
    const at = prior?.at ?? next.length;
    next[at] = prior ? { ...unknownFields(slots[prior.at]), ...message } : message;
    index.set(message.id, { at, state: message.state });
  }
  return next;
}

function readableMessages(key: string, raw: unknown): KeptMessage[] | undefined {
  if (!Array.isArray(raw)) {
    noted(new Error('The saved conversation is not a list'), `reading the saved conversation ${key}`);
    return undefined;
  }
  const messages: KeptMessage[] = [];
  for (const slot of raw) {
    const parsed = Kept.safeParse(slot);
    if (parsed.success) messages.push(parsed.data);
    else noted(parsed.error, `reading a message in the saved conversation ${key}`);
  }
  return messages.length || !raw.length ? messages : undefined;
}

function suggestionSlots(all: Record<string, unknown>, key: string, retain: Parameters<LocalEdit<unknown>>[1]) {
  const slots = Object.hasOwn(all, key) ? all[key] : [];
  if (Array.isArray(slots)) return slots;
  retainUnreadable(retain, `The saved suggestions for ${key} are not a list`);
  return [];
}

type SlotCheck = (slot: unknown) => string | undefined;

function damagedList(saved: ConversationDamage['saved'], key: string, list: unknown, readable: SlotCheck) {
  if (!Array.isArray(list)) return [{ saved, key, reason: `The saved ${saved} for ${key} are not a list` }];
  return list.flatMap((slot, index) => {
    const reason = readable(slot);
    return reason ? [{ saved, key, slot: index, reason }] : [];
  });
}

/** Messages and suggestion facts the local store holds that could not be read, named by chat key and slot. */
function localDamage(local: LocalStore): ConversationDamage[] {
  const damage: ConversationDamage[] = [];
  const kinds = [
    { saved: 'messages', raw: local.read('threads'), readable: (slot: unknown) => {
      const parsed = Kept.safeParse(slot);
      return parsed.success ? undefined : errorText(parsed.error);
    } },
    { saved: 'suggestions', raw: local.read(SUGGESTIONS_KEY), readable: (slot: unknown) =>
      decodeSuggested(slot) ? undefined : 'The saved suggestion could not be read' },
  ] as const;
  for (const { saved, raw, readable } of kinds) {
    if (raw == null) continue;
    if (!conversationMap(raw)) {
      damage.push({ saved, reason: `The saved ${saved} are not a map` });
      continue;
    }
    for (const [key, list] of Object.entries(raw)) damage.push(...damagedList(saved, key, list, readable));
  }
  return damage;
}

/**
 * Conversations kept locally when no shared conversation store is supplied. A save adds
 * messages to a conversation by id and never writes the whole set back, so two Stores asking in one conversation each
 * keep their messages. An answer still waiting is kept too, so another Store shows it waiting. A finished answer is
 * never written over by a copy that is not (a Store still showing another Store's answer as waiting), so one Store
 * cannot take back another's answer. One damaged conversation does not cost the others.
 */
export function localConversations(local: LocalStore): ConversationStore {
  const read = (raw: unknown): Record<string, KeptMessage[]> => {
    const out: Record<string, KeptMessage[]> = {};
    if (conversationMap(raw)) for (const [key, list] of Object.entries(raw)) {
      const messages = readableMessages(key, list);
      if (messages) Object.defineProperty(out, key, { value: messages, enumerable: true });
    }
    return out;
  };
  return {
    async load() {
      return ok(read(local.read('threads')));
    },
    async save(key, messages) {
      const saved = editLocal(local, 'threads', (raw, retain) => {
        const all = editableConversationMap(raw, retain, 'conversations');
        return { ...all, [key]: mergeLocalMessages(conversationSlots(all, key, retain), messages) };
      });
      return saved.ok ? ok(undefined) : saved;
    },
    damage: () => localDamage(local),
    async loadSuggested() {
      return ok(readLocalSuggestions(local));
    },
    async saveSuggested(key, entry, mode) {
      const fact = decodeSuggested(entry);
      if (!fact) return fail({ kind: 'failed', message: 'The conversation suggestion could not be read.' });
      let existing: SuggestedEntry | undefined;
      const saved = editLocal(local, SUGGESTIONS_KEY, (raw, retain) => {
        const all = editableConversationMap(raw, retain, 'conversation suggestions');
        const slots = suggestionSlots(all, key, retain);
        const current = mode === 'copy' ? existingLocalSuggestion(SuggestionFacts.parse(slots), fact) : undefined;
        if (current && !missingCopiedFact(current, fact)) {
          existing = current;
          return raw;
        }
        return { ...all, [key]: [...slots, fact] };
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
