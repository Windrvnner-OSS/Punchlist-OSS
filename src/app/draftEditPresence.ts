import type { Question } from '../domain/model';
import { rejected } from '../domain/result';
import { KEPT_TEXT_KEY } from '../ports';
import { readKeptDraft } from './keptText';
import { isFieldDraft, differsFromResponse } from './fieldDraftValue';
import type { Store } from './store';

type Edit = { dealId: string; questionId: string; field: string };
const holds = new WeakMap<Store, Set<Edit>>();

export const draftEditRefusal = rejected('This question has an unsaved response');

export function holdDraftEdit(store: Store, edit: Edit, until?: AbortSignal): () => void {
  if (until?.aborted) return () => undefined;
  const active = holds.get(store) ?? new Set<Edit>();
  holds.set(store, active);
  const registration = { ...edit };
  active.add(registration);
  // #1739: Detach drops this peer's transient hold. Kept response text stays protected.
  const release = () => {
    active.delete(registration);
    until?.removeEventListener('abort', release);
  };
  until?.addEventListener('abort', release, { once: true });
  return release;
}

export function hasDraftEdit(store: Store, question: Question): boolean {
  for (const edit of holds.get(store) ?? []) {
    if (edit.dealId === question.dealId && edit.questionId === question.id && edit.field === 'response') return true;
  }
  const saved = store.services.local.read(KEPT_TEXT_KEY);
  const draft = readKeptDraft(saved, 'edit-field', `${question.id}:response`);
  return isFieldDraft(draft) && differsFromResponse(question, draft.text);
}

/** #1739: Check after the request reaches the head of its question's write queue. */
export function queuedDraftEdit(store: Store, command: string, input: unknown): boolean {
  if (command !== 'RequestDraft') return false;
  const { empty, questionId } = input as { empty?: boolean; questionId: string };
  const question = store.get().questions[questionId];
  return !!empty && !!question && hasDraftEdit(store, question);
}
