import type { Store } from './store';
import { windowCatalog, type WindowRequest } from './windowCatalog';

type QuestionInput = Extract<WindowRequest, { name: 'CreateQuestion' }>['input'];

export function logLinkedQuestion(store: Store, input: QuestionInput) {
  return windowCatalog(store).dispatch({ name: 'CreateQuestion', input });
}
