/**
 * The suggested open question under a chat answer (#1120): once an answer finishes, the model proposes the open
 * question it may address, and the card under the answer shows it until a person uses it or puts it away.
 * `answered` is the texts of the conversation's answers, as they leave it (`answerText`).
 */
import { settled } from './settled';
import type { SuggestedEntry } from '../domain/suggested';
import { dealQuestions, type Message, type State } from './state';
import type { Store } from './store';
import { answerText } from './threads';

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

/** The card shows its current check or its kept verdict for this wording. */
export function suggestionVerdict(state: State, key: string, answerId: string, questionId: string) {
  return state.ui.verdicts[verdictKey(answerId, questionId)]
    ?? keptSuggestionVerdict(state, key, answerId, questionId);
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
 * The open questions each answer may address, for the cards under it: answer message id to question ids in the order
 * the model named them. Each question is under the newest answer that may address it. A question whose
 * response is already an answer of this conversation is not suggested again. One a person said "not this one" to is
 * not shown, nor offered under an earlier answer instead.
 */
export function suggestedFor(s: State, key: string, dealId: string, answered: ReadonlySet<string>) {
  const out = new Map<string, string[]>();
  const list = s.threads[key] ?? [];
  const open = new Set(openToSuggest(s, dealId, answered).map((q) => q.id));
  const proposals = proposalsByAnswer(s.suggested[key] ?? []);
  const offered = new Set<string>();
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.role !== 'ai' || m.state !== 'done') continue;
    const shown: string[] = [];
    for (const proposal of proposals.get(m.id) ?? []) {
      const { question, text } = proposal;
      if (text === undefined || !open.has(question) || offered.has(question)) continue;
      if (!stillAsks(s, { id: question, text })) continue;
      offered.add(question);
      if (!proposal.putAway) shown.push(question);
    }
    if (shown.length) out.set(m.id, shown);
  }
  return out;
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

/** The suggested question cards whose records are still available, in the order supplied. */
export function suggestedQuestions(s: State, dealId: string | undefined, ids: readonly string[] = []) {
  if (!dealId || !s.deals[dealId]) return [];
  return ids.map((id) => s.questions[id]).filter(Boolean);
}

/** The question can still be opened in Q&A even if the answer is no longer here. */
export function suggestedInPane(s: State, thread: readonly Message[], questionId: string, answerId: string) {
  return {
    question: s.questions[questionId],
    answer: thread.find((message) => message.id === answerId && message.state === 'done'),
  };
}
