/**
 * The suggested open question under a chat answer (#1120): once an answer finishes, the model proposes the open
 * question it may address, and the card under the answer shows it until a person uses it or puts it away.
 * `answered` is the texts of the conversation's answers, as they leave it (`answerText`).
 */
import { settled } from './settled';
import type { Question } from '../domain/model';
import type { SuggestedEntry } from '../domain/suggested';
import { convKey, scopeOfKey, type Scope } from './conversationScope';
import { dealQuestions, type Message, type State } from './state';
import type { Store } from './store';
import { answeredTexts, answerText } from './threads';

/**
 * Once an answer on a deal's or a finding's conversation finishes, the model proposes the open questions it may
 * address, if any, kept with the conversation for the cards under it (`suggestedFor`). A failed call proposes none.
 */
export async function proposeQuestion(
  store: Store, key: string, dealId: string, message: Message, answered: ReadonlySet<string>,
) {
  const ai = store.services.ai;
  const state = store.get();
  const person = state.user?.name;
  const open = openToSuggest(state, dealId, answered);
  if (!ai.suggestQuestion || !open.length) return;
  const questions = open.map(({ id, text }) => ({ id, text }));
  const offered = new Map(questions.map((question) => [question.id, question]));
  const answer = answerText(message);
  const r = await settled(() => ai.suggestQuestion!({ dealId, answer, questions }));
  if (!r.ok) return;
  for (const [order, id] of [...new Set(r.value)].entries()) {
    const current = store.get();
    // A retry can replace the text under the same message id.
    if (current.user?.name !== person || !stillAnswered(current, key, message.id, answer)) return;
    const asked = offered.get(id);
    if (asked && stillAsks(current, asked)) {
      await store.keepSuggested(key, { answer: message.id, question: id, text: asked.text, proposed: true, order });
    }
  }
}

function stillAnswered(state: State, key: string, answerId: string, text: string) {
  const current = finishedAnswer(state, key, answerId);
  return !!current && answerText(current) === text;
}

export function finishedAnswer(state: State, key: string, answerId: string) {
  return state.threads[key]?.find((message) =>
    message.id === answerId && message.role === 'ai' && message.state === 'done');
}

export const verdictKey = (answerId: string, questionId: string) => `${answerId}|${questionId}`;

export function keptSuggestionVerdict(state: State, key: string, answerId: string, questionId: string) {
  const entry = state.suggested[key]?.find((entry) => entry.answer === answerId && entry.question === questionId);
  if (entry?.text === state.questions[questionId]?.text) return entry?.verdict;
}

/**
 * The one freshness check for a proposal, at the reply and at display: the question is still there, still open, and
 * has exactly the text (compared as kept, never trimmed or folded) it was proposed for.
 */
export function stillAsks(s: State, proposal: { id: string; text: string }) {
  const q = s.questions[proposal.id];
  return !!q && q.status === 'open' && q.text === proposal.text;
}

/** The open questions a card may suggest: those whose response is not already an answer of this conversation. */
function openToSuggest(s: State, dealId: string, answered: ReadonlySet<string>) {
  return dealQuestions(s, dealId).filter((q) => q.status === 'open' && !answered.has(q.response));
}

/**
 * The open questions each answer may address, for the cards under it: answer message id to proposals in the order
 * the model named them. Each question is under the newest answer that may address it. A question whose
 * response is already an answer of this conversation is not suggested again. One a person said "not this one" to is
 * not shown, nor offered under an earlier answer instead.
 */
function suggestedFor(s: State, key: string, dealId: string, answered: ReadonlySet<string>) {
  const out = new Map<string, SuggestedEntry[]>();
  const list = s.threads[key] ?? [];
  const open = new Set(openToSuggest(s, dealId, answered).map((q) => q.id));
  const proposals = proposalsByAnswer(s.suggested[key] ?? []);
  const offered = new Set<string>();
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message.role !== 'ai' || message.state !== 'done') continue;
    const shown = visibleAnswerSuggestions(s, proposals.get(message.id) ?? [], open, offered);
    if (shown.length) out.set(message.id, shown);
  }
  return out;
}

function visibleAnswerSuggestions(
  state: State, proposals: SuggestedEntry[], open: ReadonlySet<string>, offered: Set<string>,
) {
  const shown: SuggestedEntry[] = [];
  for (const proposal of proposals) {
    const { question, text } = proposal;
    if (text === undefined || !open.has(question) || offered.has(question)) continue;
    if (!stillAsks(state, { id: question, text })) continue;
    offered.add(question);
    if (!proposal.putAway) shown.push(proposal);
  }
  return shown;
}

function visibleSuggestions(state: State, key: string, scope: Scope | null) {
  if (scope?.kind !== 'deal' && scope?.kind !== 'finding') return new Map<string, SuggestedEntry[]>();
  if (!state.deals[scope.dealId]) return new Map<string, SuggestedEntry[]>();
  return suggestedFor(state, key, scope.dealId, answeredTexts(state.threads[key] ?? []));
}

/** The open question IDs each answer may address, on a deal's or a finding's conversation. */
export function suggestions(state: State, scope: Scope): Map<string, string[]> {
  const visible = visibleSuggestions(state, convKey(scope), scope);
  return new Map([...visible].map(([answer, entries]) => [answer, entries.map(({ question }) => question)]));
}

type KeptSuggestion = Omit<SuggestedEntry, 'answer' | 'putAway'> & {
  status: Question['status'] | null;
  putAway: boolean;
  visible: boolean;
};

export interface SuggestionCard {
  question: Question;
  verdict?: SuggestedEntry['verdict'] | State['ui']['verdicts'][string];
}

/** One visibility calculation serves the kept history and the cards in display order (#1120). */
export function suggestedCards(state: State, key: string) {
  const visible = visibleSuggestions(state, key, scopeOfKey(key));
  return {
    get kept() {
      // Visibility selects the kept entries themselves, including their exact wording.
      return keptByAnswer(state, key, new Set([...visible.values()].flat()));
    },
    get cards() {
      return new Map([...visible].map(([answer, entries]) => [
        answer, entries.map((entry): SuggestionCard => ({
          question: state.questions[entry.question],
          verdict: state.ui.verdicts[verdictKey(answer, entry.question)] ?? entry.verdict,
        })),
      ]));
    },
  };
}

function keptByAnswer(state: State, key: string, visible: ReadonlySet<SuggestedEntry>) {
  const kept = new Map<string, KeptSuggestion[]>();
  for (const entry of state.suggested[key] ?? []) {
    const { answer, ...fact } = entry;
    const row = {
      ...fact,
      status: state.questions[entry.question]?.status ?? null,
      putAway: entry.putAway === true,
      visible: visible.has(entry),
    };
    const rows = kept.get(answer);
    if (rows) rows.push(row);
    else kept.set(answer, [row]);
  }
  return Object.fromEntries(kept);
}

function proposalsByAnswer(entries: SuggestedEntry[]) {
  const proposals = new Map<string, SuggestedEntry[]>();
  for (const entry of entries) {
    if (!entry.proposed) continue;
    const forAnswer = proposals.get(entry.answer);
    if (forAnswer) forAnswer.push(entry);
    else proposals.set(entry.answer, [entry]);
  }
  for (const forAnswer of proposals.values()) {
    forAnswer.sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
  }
  return proposals;
}

/** The question can still be opened in Q&A even if the answer is no longer here. */
export function suggestedInPane(s: State, thread: readonly Message[], questionId: string, answerId: string) {
  return {
    question: s.questions[questionId],
    answer: thread.find((message) => message.id === answerId && message.state === 'done'),
  };
}
