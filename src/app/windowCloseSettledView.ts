import type { Question } from '../domain/model';
import type { Result } from '../domain/result';
import { isCloseRefusal } from './commands/closeSettled';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';
import type { WindowCloseSettledRequest } from './windowCloseSettled';

type Submit = Exclude<WindowCloseSettledRequest, { name: 'ReviewCloseSettled' }>;

export function closeSettledOutcome(result: Result<unknown>) {
  if (result.ok) return { kind: 'closed' } as const;
  if (isCloseRefusal(result.error)) return result.error.closeBlocked;
  return { kind: 'failed', message: result.error.message } as const;
}

export async function submitWindowCloseSettled(store: Store, request: Submit) {
  return closeSettledOutcome(await windowCatalog(store).dispatch(request));
}

export async function closeThisSettledQuestion(store: Store, question: Question) {
  const outcome = await submitWindowCloseSettled(store, {
    name: 'CloseThisQuestion', input: { dealId: question.dealId, questionId: question.id },
  });
  if (outcome.kind === 'checklist-unavailable') store.toast(outcome.message, 'warn');
  if (outcome.kind === 'changed') {
    store.toast(`Q${question.n}’s item is no longer settled, so it was not closed`, 'warn');
  }
}
