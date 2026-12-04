/**
 * Conversations: a person's own working threads with the AI. Never a record: kept in
 * the person's own files in the shared folder (the window's store is only a cache), keyed by scope. An answer is applied only to the pending
 * message it was requested for, so navigating, retrying or deleting mid-flight
 * cannot misplace it.
 */
import { CheckAnswer } from './actions/checkAnswer';
import type { Store } from './store';
import { answer, answeredTexts, answerText, withoutFindingLinks } from './conversationAnswer';
import { conversationIntakePending, queueConversation } from './conversationIntake';
import { convKey, filesDealOf, scopeHash, scopeValid, type Scope } from './conversationScope';

export { stopAnswer } from './chatResearch';
export { answerText, withoutFindingLinks } from './conversationAnswer';
export { submitConversation, type ConversationSubmission, type ConversationReceipt } from './conversationIntake';
export { convKey, dealIdOf, filesDealOf, scopeHash, scopeValid, type Scope } from './conversationScope';
import { settled } from './settled';
import { readPage } from './actions/readCitedPage';
import { dealQuestions, type State, type Message } from './state';
import { docKey, type Question, type Source } from '../domain/model';
import { CreateQuestion, UseAsResponse } from './commands/questions';
import { findQuestions } from '../domain/suggest';
import { wordStartMatcher } from '../domain/words';
import { suggestedFor } from './suggestedQuestion';
import { FINDING_LINKS, pageOf } from '../domain/cite';
import { TITLE_MAX } from './commands/findings';
import { chipsSendable, dealCopied, filesSendable } from './attachments';
import { isText, keptDrafts, moveKey } from './keptText';
import {
  boxWithRefused, initializeRefusedCommands, interruptedNow, keptForRetry, setLogQuestion, showsLogQuestion,
  takeFromBox,
} from './refusedCommands';

/** The scope a stored conversation is about, from its key; null for a key this version does not know. */
export function scopeOfKey(key: string): Scope | null {
  if (key === 'all') return { kind: 'all' };
  let m = /^all:(c[0-9a-z]{4,24})$/.exec(key); if (m) return { kind: 'all', conv: m[1] };
  m = /^deal:(d_[0-9A-Z]{26})(?::(c[0-9a-z]{4,24}))?$/.exec(key); if (m) return m[2] ? { kind: 'deal', dealId: m[1], conv: m[2] } : { kind: 'deal', dealId: m[1] };
  m = /^f:(d_[0-9A-Z]{26}):(f_[0-9A-Z]{26})$/.exec(key); if (m) return { kind: 'finding', dealId: m[1], findingId: m[2] };
  m = /^q:(d_[0-9A-Z]{26}):(q_[0-9A-Z]{26})$/.exec(key); if (m) return { kind: 'question', dealId: m[1], questionId: m[2] };
  return null;
}
/** A new conversation's id. */
export const newConv = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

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


let drafts: { text: Map<string, string>; next: Map<string, string> } | undefined;
const composerDrafts = () => drafts ??= {
  text: keptDrafts('composer', isText),
  next: keptDrafts('next-conversation', isText),
};

/** Load both maps before recovery can move saved drafts and their conversation slots to a copy. */
export function initializeComposerDrafts() {
  composerDrafts();
  initializeRefusedCommands();
}

/** The ask box's next conversation is kept with its draft. Within a conversation, keep using that scope. */
export function composerScope(given: Scope, launching: boolean): { scope: Scope; launchSlot?: string } {
  if (!launching) return { scope: given };
  const launchSlot = given.kind === 'all' ? 'all' : `deal:${given.dealId}`;
  const { next } = composerDrafts();
  const conv = next.get(launchSlot) ?? newConv();
  if (!next.has(launchSlot)) next.set(launchSlot, conv);
  const scope: Scope = given.kind === 'all' ? { kind: 'all', conv } : { kind: 'deal', dealId: given.dealId, conv };
  return { scope, launchSlot };
}

const composerVersions = new WeakMap<Map<string, string>, Map<string, object>>();

export const composerText = (key: string) => composerDrafts().text.get(key) ?? '';
export function setComposerText(key: string, text: string) {
  const kept = composerDrafts().text;
  const versions = composerVersions.get(kept) ?? new Map<string, object>();
  composerVersions.set(kept, versions);
  versions.set(key, {});
  if (text) kept.set(key, text);
  else kept.delete(key);
}

type SendView = {
  launchSlot?: string;
  navigate(hash: string): void;
  sending?(): void;
  textChanged?(): void;
  refused?(): void;
};

/**
 * The box and its saved draft are already clear, so a restart after the save cannot bring the question back. A refusal
 * (storage full, a copied install, ...) has been told by the store, except input rejected before planning, said here.
 * The question then goes back at the head of its box, ahead of anything typed since, so it can be sent again,
 * unless the store kept it as interrupted work to retry (#955).
 */
async function logTypedQuestion(store: Store, dealId: string, question: string, key: string, view: SendView) {
  // The text going back in the box is the way to try again: a Retry as well could log it twice.
  const before = interruptedNow(store);
  const result = await store.dispatch(CreateQuestion, { dealId, text: question }, {
    idempotencyKey: 'ask-addq-' + dealId, noRetry: true,
  });
  if (result.ok) return;
  if (result.error.kind === 'invalid') store.toast(result.error.message, 'warn');
  if (keptForRetry(store, before, dealId, question)) return;
  setComposerText(key, boxWithRefused(key, question, composerText(key)));
  view.textChanged?.();
  view.refused?.();
}

/**
 * Send the latest draft after file checks. A **Log Question** box logs its question; everything else is asked of the
 * model. Typed words are never taken as a command (#1054).
 */
export async function sendTyped(store: Store, scope: Scope, view: SendView) {
  const key = convKey(scope);
  const person = store.get().user?.name;
  if (!composerText(key).trim() || store.readOnly() || scopeValid(store.get(), scope) !== true) return;
  if (!(await chipsSendable(store, key))) return;
  const state = store.get();
  // #1739: Attachment checks belong to the signed-in account that started the send.
  if (state.user?.name !== person) return;
  const filesDeal = filesDealOf(state, scope);
  // A recovered copy now has the draft and files (#117). Do not clear or send them from the old scope.
  if (store.readOnly() || scopeValid(state, scope) !== true || (filesDeal && dealCopied(store, filesDeal))) return;
  const dealId = scope.kind === 'deal' ? scope.dealId : undefined;
  if (dealId && showsLogQuestion(key, composerText(key))) {
    await sendLogQuestion(store, dealId, key, view);
    return;
  }
  await sendComposerConversation(store, scope, key, view);
}

/**
 * A refused question put back at the head of the box is logged alone, and what was typed after it stays (#955);
 * otherwise the whole box is the question, and the chip comes off with it.
 */
async function sendLogQuestion(store: Store, dealId: string, key: string, view: SendView) {
  const { send: question, rest, held } = takeFromBox(key, composerText(key).trim());
  if (!question) return;
  if (!held) setLogQuestion(key, false);
  setComposerText(key, rest);
  view.textChanged?.();
  view.sending?.();
  await logTypedQuestion(store, dealId, question, key, view);
}

function sentChips(store: Store, key: string) {
  return store.get().ui.attachments.filter((chip) =>
    chip.conv === key && chip.state === 'done' && chip.doc && chip.docId);
}

async function sendComposerConversation(store: Store, scope: Scope, key: string, view: SendView) {
  if (conversationIntakePending(store, key)) return;
  const text = composerDrafts().text;
  const version = composerVersions.get(text)?.get(key);
  const chips = sentChips(store, key);
  const launch = view.launchSlot && composerDrafts().next.get(view.launchSlot);
  const result = await queueConversation(store, {
    scope, text: composerText(key), attachments: chips.map((chip) => ({ doc: chip.doc!, docId: chip.docId! })),
  }, true);
  if (!result.ok) {
    view.refused?.();
    return;
  }
  // #1739: A recovered copy can take ownership while the original question is being kept.
  if (moveKey(key) !== key) return;
  // #1739: A restored draft may receive its first edited version while the save is pending.
  if (composerVersions.get(text)?.get(key) === version) setComposerText(key, '');
  store.ui((ui) => ({ attachments: ui.attachments.filter((chip) => !chips.includes(chip)) }));
  view.textChanged?.();
  view.sending?.();
  if (view.launchSlot && composerDrafts().next.get(view.launchSlot) === launch) {
    composerDrafts().next.delete(view.launchSlot);
    view.navigate(scopeHash(scope));
  }
}

export async function ask(store: Store, scope: Scope, text: string) {
  const chips = sentChips(store, convKey(scope));
  const attachments = chips.map((chip) => ({ doc: chip.doc!, docId: chip.docId! }));
  const result = await queueConversation(store, { scope, text, attachments }, true);
  if (!result.ok) return;
  store.ui((ui) => ({ attachments: ui.attachments.filter((chip) => !chips.includes(chip)) }));
  await result.value.done;
}

/** A reply that failed, with the conversation as it is now; null when it no longer is (retried meanwhile, or gone). */
function failedReply(store: Store, key: string, messageId: string) {
  const list = store.get().threads[key] ?? [];
  const i = list.findIndex((m) => m.id === messageId);
  return i >= 1 && list[i].role === 'ai' && list[i].state === 'failed' ? { list, i } : null;
}

export async function retry(store: Store, scope: Scope, messageId: string) {
  const ro = store.readOnly();
  if (ro) {
    store.toast(ro, 'warn');
    return;
  }
  const key = convKey(scope);
  const before = failedReply(store, key, messageId);
  if (!before) return;
  // the files that went with the question go again, or nothing is asked (#671)
  const files = before.list[before.i - 1].attached ?? [];
  const filesDeal = filesDealOf(store.get(), scope);
  if (filesDeal && files.length && !(await filesSendable(store, filesDeal, files))) return;
  const now = failedReply(store, key, messageId);
  if (!now) return;
  const { list, i } = now;
  store.setThread(key, list.map((m) => (m.id === messageId ? { ...m, state: 'pending' as const } : m)));
  const question = list[i - 1];
  await store.track(answer(store, scope, messageId, question.text, list.slice(0, i - 1), question.attached ?? []));
}

/** The open question each answer may address, on a deal's or a finding's conversation (a question's is its own). */
export function suggestions(s: State, scope: Scope): Map<string, string[]> {
  if (scope.kind !== 'deal' && scope.kind !== 'finding') return new Map();
  const list = s.threads[convKey(scope)] ?? [];
  return suggestedFor(s, scope.dealId, list, answeredTexts(list));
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

/**
 * A person asks the model whether an answer addresses the open question suggested under it. The verdict
 * is kept for this session, for the card to show; nothing else changes. Without the port's `addresses` there is no asking.
 */
export async function askVerdict(store: Store, dealId: string, questionId: string, m: Message) {
  const ai = store.services.ai; const q = store.get().questions[questionId]; const key = `${m.id}|${questionId}`;
  if (!ai.addresses || !q || store.get().ui.verdicts[key] === 'asking') return;
  const set = (v: State['ui']['verdicts'][string]) => store.ui((ui) => ({ verdicts: { ...ui.verdicts, [key]: v } }));
  set('asking');
  const asked = { dealId, question: q.text, answer: answerText(m) };
  const r = await settled(() => CheckAnswer.run(store, asked));
  set(r.ok ? r.value : 'failed');
}

/**
 * `from` says what cited it; `ask` is the question that led to the answer, when an answer cited it; `dealId` only on
 * answers across deals; `quote` the passage the citation names, marked on its page when it occurs there once (absent
 * when two citations of one page name different passages).
 */
export interface DocRef {
  doc: string; docId: string; loc: string; from: string; ask?: string; dealId?: string; quote?: string;
}
const pageKey = (loc: string) => { const m = /p\.\s*(\d+)/.exec(loc); if (m) return 'p. ' + m[1]; const sh = /^([^!]+)!/.exec(loc); return sh ? sh[1] : loc; };

/**
 * The documents under review in a conversation, one entry per document page, in order. This is the
 * reading list and what the arrows step through.
 *   - on a finding: the finding's own sources, the evidence a reviewer signs off on;
 *   - on a question: the sources of its response, or of its draft while there is no response;
 *   - on a deal or across deals, where nothing is under review: what the answers cited.
 * Follow-up answers on a finding or question do not add to the list: a citation in one opens on its own (ui.docAside).
 */
export function conversationDocs(s: State, scope: Scope): DocRef[] {
  const out: (DocRef & { page: string; locs: string[] })[] = [];
  const add = (src: Source, from: string, ask?: string) => {
    const page = pageKey(src.loc || ''); const ex = out.find((x) => docKey(x) === docKey(src) && x.page === page);
    if (ex) {
      if (src.loc && !ex.locs.includes(src.loc)) {
        ex.locs.push(src.loc);
        ex.loc = ex.locs.join(' · ');
      }
      if (ex.quote !== src.quote) delete ex.quote;      // two passages on one page: neither is marked
      return;
    }
    const quote = src.quote ? { quote: src.quote } : {};
    out.push({
      doc: src.doc, docId: src.docId, dealId: src.dealId, loc: src.loc || '', from, ask, page,
      locs: src.loc ? [src.loc] : [], ...quote,
    });
  };
  if (scope.kind === 'finding') { for (const x of s.findings[scope.findingId]?.sources ?? []) add(x, 'From the finding'); return out; }
  if (scope.kind === 'question') { const q = s.questions[scope.questionId]; for (const x of (q?.response ? q.provenance?.sources : q?.draft?.sources) ?? []) add(x, q?.response ? 'From the response' : 'From the draft'); return out; }
  (s.threads[convKey(scope)] ?? []).forEach((m, i, all) => { if (m.role === 'ai') for (const x of m.sources ?? []) add(x, `From answer ${Math.floor(i / 2) + 1}`, all[i - 1]?.role === 'me' ? all[i - 1].text : undefined); });
  return out;
}
/** Where a source sits in the list, or -1 when it is not part of it. */
export const findDoc = (docs: DocRef[], src: Source) => docs.findIndex((d) => docKey(d) === docKey(src) && pageKey(d.loc.split(' · ')[0]) === pageKey(src.loc || ''));
export const docIndex = (docs: DocRef[], src: Source) => Math.max(0, findDoc(docs, src));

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
