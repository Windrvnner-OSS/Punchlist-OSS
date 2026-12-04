/**
 * Conversations: a person's own working threads with the AI. Never a record: kept in
 * the person's own files in the shared folder (the window's store is only a cache), keyed by scope. An answer is applied only to the pending
 * message it was requested for, so navigating, retrying or deleting mid-flight
 * cannot misplace it.
 */
import { samePerson } from '../domain/names';
import type { Store } from './store';
import type { WindowCatalog } from './windowCatalog';
import { answer } from './conversationAnswer';
import { answerText, withoutFindingLinks } from './threads';
import { conversationIntakePending, queueConversation } from './conversationIntake';
import { convKey, filesDealOf, scopeHash, scopeOfKey, scopeValid, type Scope } from './conversationScope';

export { stopAnswer } from './chatResearch';
export { conversationDocs, docIndex, findDoc, type DocRef } from './conversationDocs';
export { answerText, withoutFindingLinks } from './threads';
export { submitConversation, type ConversationSubmission, type ConversationReceipt } from './conversationIntake';
export { convKey, dealIdOf, filesDealOf, scopeHash, scopeOfKey, scopeValid, type Scope } from './conversationScope';
import { readPage } from './actions/readCitedPage';
import type { DocRef } from './conversationDocs';
import { dealQuestions, type Attachment, type State, type Message } from './state';
import { docKey, type Question, type Source } from '../domain/model';
import { UseAsResponse } from './commands/questions';
import { findQuestions } from '../domain/suggest';
import { wordStartMatcher } from '../domain/words';
import { verdictKey } from './suggestedQuestion';
import { FINDING_LINKS, pageOf } from '../domain/cite';
import { TITLE_MAX } from './commands/findings';
import { sentChips } from './attachments';
export { composerScope, composerText, initializeComposerDrafts, newConv, setComposerText } from './composerDrafts';

export function scopeOfRoute(r: State['ui']['route']): Scope | null {
  if (r.name === 'chat') return r.dealId ? (r.conv ? { kind: 'deal', dealId: r.dealId, conv: r.conv } : { kind: 'deal', dealId: r.dealId }) : r.conv ? { kind: 'all', conv: r.conv } : { kind: 'all' };
  if (r.name === 'finding') return { kind: 'finding', dealId: r.dealId, findingId: r.findingId };
  if (r.name === 'question') return { kind: 'question', dealId: r.dealId, questionId: r.questionId };
  return null;
}

/** One past conversation, as the Past conversations list shows it. */
export interface PastConversation { key: string; scope: Scope; dealId?: string; /** what it was about, for one about a finding or a question */ about?: string; title: string; preview: string; at: string; words: string }
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
/**
 * Every conversation with something asked in it, newest first. Those of a deal that has been deleted are left out.
 * The title is the first question; the preview is the start of the latest answer.
 */
export function pastConversations(s: State): PastConversation[] {
  const out: PastConversation[] = [];
  for (const [key, list] of Object.entries(s.threads)) {
    const scope = scopeOfKey(key); if (!scope || !Array.isArray(list)) continue;
    const first = list.find((m) => m.role === 'me'); if (!first) continue;
    const dealId = scope.kind === 'all' ? undefined : scope.dealId;
    if (dealId && !s.deals[dealId]) continue;
    const last = list[list.length - 1]; const ai = [...list].reverse().find((m) => m.role === 'ai');
    const preview = !ai ? '' : ai.state === 'pending' ? 'Answering…'
      : ai.state === 'failed' ? 'Couldn’t get an answer' : oneLine(answerText(ai));
    const about = scope.kind === 'finding' ? s.findings[scope.findingId]?.title ?? 'Finding' : scope.kind === 'question' ? (s.questions[scope.questionId] ? `Q${s.questions[scope.questionId].n}` : 'Question') : undefined;
    out.push({ key, scope, dealId, about, title: oneLine(first.text), preview, at: last.at, words: list.map((m) => m.text).join(' ').toLowerCase() });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

function dayGroup(at: string, now: Date): 'today' | 'week' | 'older' {
  const then = new Date(at);
  const today = +new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.floor((today - +new Date(then.getFullYear(), then.getMonth(), then.getDate())) / 864e5);
  return days <= 0 ? 'today' : days < 7 ? 'week' : 'older';
}

/** Past conversations in the chosen deal and matching every word, with headings at local day boundaries. */
export function pastConversationList(store: Store, { dealId, allDeals, search }: {
  dealId?: string; allDeals: boolean; search: string;
}) {
  const state = store.get();
  const every = pastConversations(state);
  const words = search.trim().toLowerCase();
  const matches = wordStartMatcher(words);
  const now = new Date(store.services.clock.now());
  let previous: ReturnType<typeof dayGroup> | undefined;
  const rows = every.filter((conversation) => {
    if (!allDeals && conversation.dealId !== dealId) return false;
    return matches(`${conversation.title} ${conversation.words}`);
  }).map((conversation) => {
    const group = dayGroup(conversation.at, now);
    const startsGroup = group !== previous;
    previous = group;
    const dealName = allDeals && conversation.dealId ? state.deals[conversation.dealId]?.name : '';
    const aboutParts = [dealName, conversation.about].filter((part): part is string => !!part);
    return { conversation, group, startsGroup, aboutParts };
  });
  return { rows, words, now, hasConversations: every.length > 0 };
}


export async function ask(store: Store, scope: Scope, text: string) {
  const chips = sentChips(store, convKey(scope));
  const attachments = chips.map(({ doc, docId }) => ({ doc, docId }));
  const sent = new Set<Attachment>(chips);
  const result = await queueConversation(store, { scope, text, attachments }, true);
  if (!result.ok) return;
  store.ui((ui) => ({ attachments: ui.attachments.filter((chip) => !sent.has(chip)) }));
  await result.value.done;
}

/** A brief paragraph in order: its plain text as strings, and each finding link as its match. */
export function briefParts(paragraph: string): (string | RegExpMatchArray)[] {
  const parts: (string | RegExpMatchArray)[] = [];
  let start = 0;
  for (const link of paragraph.matchAll(FINDING_LINKS)) {
    parts.push(paragraph.slice(start, link.index), link);
    start = link.index + link[0].length;
  }
  return [...parts, paragraph.slice(start)].filter((part) => part !== '');
}


/** A new question from a finding starts with the answer. On a deal, it starts with what was asked. */
export const questionFromAnswer = (scope: Scope, answer: Message, asked: string) =>
  scope.kind === 'finding' ? answerText(answer) : asked;

/** The answer's first sentence, without its last punctuation, starts the new finding's title. */
export function findingFromAnswer(answer: Message) {
  const text = withoutFindingLinks(answer.text);
  const preview = answerText(answer);
  // the first sentence ends at a . ! or ? followed by a space or the end, so "1.5x" and "U.S." do not end it; nothing is cut
  const sentence = /^.*?[.!?](?=\s|$)/s.exec(preview)?.[0] ?? preview;
  // a sentence longer than a title may be is left for the person to word: nothing is cut, and the body keeps it all
  const title = sentence.trim().replace(/[.!?]$/, '');
  return { text, preview, title: title.length > TITLE_MAX ? '' : title };
}

/** The current response to confirm before replacement, when one is present. */
export const responseToReplace = (question?: Question) => question?.response.trim() ? question.response : null;

/** Read the question itself so undoing the response brings the check back. */
export function answerWasUsed(question: Question, answer: Message) {
  const response = responseToReplace(question);
  return response !== null && response === answerText(answer);
}

/** A person makes an answer the response, with its sources and only once however often it is pressed. */
export function useAnswer(
  store: Store, dealId: string, questionId: string, answer: Message, over: string | null = null,
) {
  return store.dispatch(UseAsResponse, {
    dealId, questionId, text: answerText(answer), sources: answer.sources ?? [], over: over ?? '',
  }, { idempotencyKey: 'use-' + answer.id });
}

/** Status and response labels eligible for a question in the answer picker. */
export function answerPickerTags(question: Question): string[] {
  if (question.status === 'answered') return ['Answered'];
  const tags: string[] = [];
  if (question.status === 'closed') tags.push('Closed');
  if (responseToReplace(question) !== null) tags.push('Has a response');
  return tags;
}

/** The question picker searches within Open or All and counts Open before searching. */
export function answerQuestionChoices(state: State, dealId: string, typed: string, all: boolean) {
  const questions = dealQuestions(state, dealId);
  const open = questions.filter((question) => question.status === 'open');
  const within = all ? questions : open;
  return { rows: findQuestions(typed, within), hasQuestions: within.length > 0, openCount: open.length };
}

/** Check the saved answer through the catalog and show its progress on the card. */
export async function askVerdict(
  store: Store, catalog: WindowCatalog, conversation: string, questionId: string, answerId: string,
) {
  const state = store.get();
  const key = verdictKey(answerId, questionId);
  if (!state.questions[questionId] || state.ui.verdicts[key] === 'asking') return;
  store.ui((ui) => ({ verdicts: { ...ui.verdicts, [key]: 'asking' } }));
  const result = await catalog.dispatch({
    name: 'CheckSuggestion', input: { conversation, answerId, questionId },
  });
  const current = store.get();
  if (!samePerson(current.user?.name, state.user?.name)) return;
  store.ui((ui) => {
    const verdicts = { ...ui.verdicts };
    if (!result.ok && !('suggestionSavePending' in result)) verdicts[key] = 'failed';
    else delete verdicts[key];
    return { verdicts };
  });
}

/** The page a citation names in its first location. */
export const citedPageOf = (loc: string): number | null => pageOf(loc.split(' · ')[0]);

/** The quote to mark on the page shown: only the page the citation names (its first location) carries it. */
export const quoteForPage = (ref: { loc: string; quote?: string }, shown: number | null): string | undefined =>
  shown !== null && shown === citedPageOf(ref.loc) ? ref.quote : undefined;

export function findCitingPage(docs: DocRef[], current: DocRef, page: number): number {
  return docs.findIndex((doc) => docKey(doc) === docKey(current) && citedPageOf(doc.loc) === page);
}

export function findDraftEntry(docs: DocRef[], docId: string): number {
  return docs.findIndex((doc) => doc.docId === docId);
}

/** Coordinates inside the sheet preview, when the citation identifies a cell. */
export function sheetCitation(cell: string | undefined): { column: string; row: number } | null {
  const match = cell ? /^([A-Z]+)(\d+)$/.exec(cell) : null;
  return match ? { column: match[1], row: Number(match[2]) } : null;
}

export const pageKeyFor = (dealId: string, ref: { doc: string; docId: string; loc: string }) => `${dealId}|${docKey(ref)}|${ref.loc}`;
type PageReference = { doc: string; docId: string; loc: string };
const pendingPages = new WeakMap<Store, Map<string, Promise<void>>>();

/** Load a page for reading mode; cached in state so the panel is a pure view. */
export function loadPage(store: Store, dealId: string, ref: PageReference, retry = false): Promise<void> {
  const key = pageKeyFor(dealId, ref);
  const pending = pendingPages.get(store) ?? new Map<string, Promise<void>>();
  const reading = pending.get(key);
  if (reading) return reading;
  const current = store.get().pages[key];
  if (current === 'loading' || (current && current.kind !== 'failed' && !(retry && current.kind === 'missing'))) {
    return Promise.resolve();
  }
  const read = Promise.resolve().then(() => readWindowPage(store, dealId, ref, key)).finally(() => pending.delete(key));
  pending.set(key, read);
  pendingPages.set(store, pending);
  store.setPage(key, 'loading');
  return read;
}

async function readWindowPage(store: Store, dealId: string, ref: PageReference, key: string) {
  const result = await readPage(store, dealId, ref);
  if (result.ok) store.setPage(key, result.value);
  else {
    const kind = result.error.kind === 'notFound' ? 'missing' : 'failed';
    store.setPage(key, { kind, message: result.error.message });
  }
}
