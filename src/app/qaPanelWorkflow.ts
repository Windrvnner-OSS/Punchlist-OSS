import type { Question } from '../domain/model';
import { CreateQuestion } from './commands/questions';
import { createdRecord } from './createdRecord';
import { hasLogVersion } from './drafting';
import { workstreamForNew, type State } from './state';
import type { Store } from './store';

export function qaQuestionOpensResolve(state: State, question: Question) {
  return !state.conflicts[question.id] && hasLogVersion(state, question);
}

export function qaPanelView(state: State, question: Question | null, list: Question[]) {
  if (!question) return null;
  if (state.conflicts[question.id]) return { kind: 'conflict' as const, question };
  const index = list.indexOf(question);
  return {
    kind: 'detail' as const, question, index, count: list.length,
    neighbor: (list[index + 1] ?? list[index - 1])?.id ?? null,
  };
}

export type QaDeleteReturn = { id: string; to: string | null };

export function qaDeleteReturn(
  questions: State['questions'], selected: string | null, previous: QaDeleteReturn | null,
) {
  if (!previous || selected !== previous.to) return { pending: null };
  if (questions[previous.id]) return { pending: null, restored: previous.id };
  return { pending: previous };
}

export async function addQaPanelQuestion(store: Store, dealId: string, filteredWorkstream: string) {
  const result = await store.dispatch(
    CreateQuestion, { dealId, text: '', workstream: workstreamForNew(filteredWorkstream) },
    { idempotencyKey: 'qa-add' },
  );
  if (!result.ok) return false;
  const question = createdRecord(store.get(), result.value.opId, 'questions');
  if (!question) return false;
  store.ui({ selectedQuestion: question.id });
  return true;
}
