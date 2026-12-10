import { selectMessage } from './conversationMessage';
/**
 * The suggested open question under a chat answer (#1120): once an answer finishes, the model proposes the open
 * question it may address, and the card under the answer shows it until a person uses it or puts it away.
 * `answered` is the texts of the conversation's answers, as they leave it (`answerText`).
 */
import { conversationVersion } from '../domain/conversationEvent';
import { samePerson } from '../domain/names';
import { resultValue, type Result } from '../domain/result';
import type { ConversationEvent, FollowUpOutcome } from '../ports/conversations';
import { settled } from './settled';
import type { Question } from '../domain/model';
import type { SuggestedEntry } from '../domain/suggested';
import { scopeOfKey, type Scope } from './conversationScope';
import { dealQuestions, type Message, type State } from './state';
import type { Store } from './store';
import { answeredTexts, answerText } from './threads';
import { keepProposal } from './keepProposal';

/**
 * Once an answer on a deal's or a finding's conversation finishes, the model proposes the open questions it may
 * address, if any, kept with the conversation for the cards under it (`suggestedFor`). A failed call proposes none.
 */
export async function proposeQuestion(
  store: Store, key: string, dealId: string, message: Message,
  answered: ReadonlySet<string>,
  frozen?: { id: string; text: string }[],
  current?: () => boolean,
): Promise<FollowUpOutcome> {
  const durable = frozen !== undefined;
  const event = message.event;
  const state = store.get();
  const person = state.user?.name;
  const ai = store.services.ai;
  const suggest = ai.suggestQuestion;
  const questions = frozen ?? questionsForSuggestion(state, dealId, message.id, answered);
  const answer = answerText(message);
  const fresh = () => (!current || current()) && acceptsProposal(store.get(), key, message, answer, person);
  const stale = () => new Error('The original account or exact finished answer is no longer current.');
  if ((event || durable) && !fresh()) return proposalRefusal(durable, stale());
  if (!suggest || !questions.length) {
    return proposalRefusal(durable, new Error('The suggestion service or frozen questions are unavailable.'));
  }

  // No write precedes the frozen model call. Keep a thrown provider error intact, including its tags.
  const model = () => suggest.call(ai, { dealId, answer, questions });
  const result = durable ? await frozenSuggestion(model) : await settled(model);
  if (!result.ok) return proposalRefusal(durable, result.error);
  if (durable && !fresh()) return proposalRefusal(durable, stale());
  const serviceCurrent = () => store.services.ai.suggestQuestion === suggest;
  if (durable && !serviceCurrent()) {
    return proposalRefusal(durable, new Error('The suggestion service changed during the model call.'));
  }
  await saveProposals(store, {
    key, message, answer, fresh, serviceCurrent, questions, ids: result.value, event, durable,
  });
  return { kind: 'applied' };
}

function proposalRefusal(durable: boolean, cause: unknown): FollowUpOutcome {
  return durable ? { kind: 'refused', cause } : { kind: 'applied' };
}

async function frozenSuggestion(call: () => Promise<Result<string[]>>) {
  try {
    return await call();
  } catch (error) {
    return { ok: false as const, error };
  }
}

type Proposed = {
  key: string;
  message: Message;
  answer: string;
  fresh: () => boolean;
  serviceCurrent: () => boolean;
  questions: { id: string; text: string }[];
  ids: string[];
  event?: ConversationEvent;
  durable: boolean;
};

async function saveProposals(
  store: Store, { key, message, answer, fresh, serviceCurrent, questions, ids, event, durable }: Proposed,
) {
  const offered = new Map(questions.map((question) => [question.id, question]));
  for (const [order, id] of [...new Set(ids)].entries()) {
    if (!fresh()) return;
    const asked = offered.get(id);
    if (!asked || !stillAsks(store.get(), asked)) continue;
    const saved = await keepProposal(store, {
      conversation: key, answerId: message.id, answer, questionId: id, text: asked.text, order, event,
    });
    if (!durable) continue;
    resultValue(saved);
    requireCurrentProposal(fresh, serviceCurrent);
  }
}

// #2128: After a proposal write starts, staleness is not permission to release the claim.
function requireCurrentProposal(fresh: () => boolean, serviceCurrent: () => boolean) {
  if (!fresh()) throw new Error('The account or finished answer changed after a proposal write started.');
  if (!serviceCurrent()) throw new Error('The suggestion service changed after a proposal write started.');
}

function acceptsProposal(state: State, key: string, message: Message, text: string, person: string | undefined) {
  if (!samePerson(state.user?.name, person)) return false;
  const current = finishedAnswer(state, key, message.id, message.event);
  return !!current && answerText(current) === text;
}

function isFinishedAnswer(message: Message) {
  return message.role === 'ai' && message.state === 'done';
}

export function finishedAnswer(state: State, key: string, answerId: string, event?: ConversationEvent) {
  return selectMessage(state.threads[key], { id: answerId, version: event && conversationVersion(event) },
    undefined, isFinishedAnswer);
}


/**
 * The one freshness check for a proposal, at the reply and at display: the question is still there, still open, and
 * has exactly the text (compared as kept, never trimmed or folded) it was proposed for.
 */
export function stillAsks(s: State, proposal: { id: string; text: string }) {
  const q = s.questions[proposal.id];
  return !!q && q.status === 'open' && q.text === proposal.text;
}

export function questionsForSuggestion(state: State, dealId: string, answerId: string, answered: ReadonlySet<string>) {
  return openToSuggest(state, dealId, answered, answerId).map(({ id, text }) => ({ id, text }));
}

export function answerForSuggestion(state: State, key: string, id: string, version?: string) {
  if (version) return selectMessage(state.threads[key], { id, version }, undefined, isFinishedAnswer);
  // A caller who did not name a version chooses the current finished answer once, at dispatch.
  return state.threads[key]?.slice().reverse().find((message) => message.id === id && isFinishedAnswer(message));
}

export function suggestionVersion(message: Message, version?: string) {
  return version ?? (message.event && conversationVersion(message.event));
}

/** The open questions a card may suggest: those whose response is not already an answer of this conversation. */
function openToSuggest(s: State, dealId: string, answered: ReadonlySet<string>, answerId?: string) {
  return dealQuestions(s, dealId).filter((q) => q.status === 'open' && !answered.has(q.response)
    && (!answerId || q.answerOrigin !== answerId));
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
  const displayed = new Set<string>();
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message.role !== 'ai' || message.state !== 'done') continue;
    const version = message.event && conversationVersion(message.event);
    const matching = (proposals.get(message.id) ?? []).filter((entry) =>
      entry.answerVersion ? entry.answerVersion === version : !displayed.has(message.id));
    displayed.add(message.id);
    const shown = visibleAnswerSuggestions(s, matching, open, offered);
    if (shown.length) out.set(message.id, [...(out.get(message.id) ?? []), ...shown]);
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
    if (state.questions[question]?.answerOrigin === proposal.answer) continue;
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

type KeptSuggestion = Omit<SuggestedEntry, 'answer' | 'putAway'> & {
  status: Question['status'] | null;
  putAway: boolean;
  visible: boolean;
};

interface SuggestionCard {
  question: Question;
  verdict?: SuggestedEntry['verdict'];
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
          verdict: entry.verdict,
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

type OrderedProposal = SuggestedEntry & { order: number };

function isOrderedProposal(entry: SuggestedEntry): entry is OrderedProposal {
  return entry.proposed === true && entry.order !== undefined;
}

function proposalsByAnswer(entries: SuggestedEntry[]) {
  const proposals = new Map<string, OrderedProposal[]>();
  for (const entry of entries) {
    if (!isOrderedProposal(entry)) continue;
    const forAnswer = proposals.get(entry.answer);
    if (forAnswer) forAnswer.push(entry);
    else proposals.set(entry.answer, [entry]);
  }
  for (const forAnswer of proposals.values()) {
    forAnswer.sort((left, right) => left.order - right.order);
  }
  return proposals;
}
