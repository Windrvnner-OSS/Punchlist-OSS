import type { Question } from '../domain/model';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

/** The Q&A panel shows the draft once its request starts and observes its later result in state. */
export function requestDraft(store: Store, { dealId, id: questionId }: Pick<Question, 'dealId' | 'id'>): void {
  void windowCatalog(store).dispatch({ name: 'RequestQuestionDraft', input: { dealId, questionId } });
}
