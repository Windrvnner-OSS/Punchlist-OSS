import { fail, invalid } from '../domain/result';
import type { Question } from '../domain/model';
import { isChangedElsewhere } from './changedElsewhere';
import { commitWindowField } from './windowCatalog';
import type { Store } from './store';

export type EditableQuestionField =
  'text' | 'askedBy' | 'received' | 'workstream' | 'priority' | 'respondedBy' | 'responded';

export function questionFieldCommit(store: Store, question: Question, field: EditableQuestionField) {
  const { dealId, id: questionId } = question;
  const pick = field === 'workstream' || field === 'priority';
  return async (value: string, over?: string) => {
    // Picks carry the value the person saw, and need a notice because they have no inline editor (#202).
    const base = pick ? question[field] : over;
    if (base === undefined) return fail(invalid('The original field value is required'));
    const result = await commitWindowField(store, {
      name: 'EditQuestionField', input: { dealId, questionId, field, value },
      base,
    });
    if (result.ok || result.error.kind === 'storageFull') return result;
    const changed = isChangedElsewhere(result.error);
    if (pick || !changed) store.toast(result.error.message, 'warn');
    return result;
  };
}


export function selectAfterQuestionDelete(store: Store, questionId: string, nextId: string | null) {
  const { questions, ui } = store.get();
  const selected = ui.selectedQuestion;
  if (nextId && questions[nextId] && (selected === questionId || !selected || !questions[selected])) {
    store.ui({ selectedQuestion: nextId });
  }
}
