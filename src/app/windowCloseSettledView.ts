import type { Question } from '../domain/model';
import type { Result } from '../domain/result';
import { closeDisposition, type CloseOutcome } from './commands/closeSettled';
import type { Store } from './store';
import { windowApprovalFailure, windowCatalog } from './windowCatalog';
import type { WindowCloseSettledRequest } from './windowCloseSettled';

type Submit = Exclude<WindowCloseSettledRequest, { name: 'ReviewCloseSettled' }>;

export function closeSettledOutcome(result: Result<unknown>): CloseOutcome {
  return result.ok ? { kind: 'closed' } : closeDisposition(result.error);
}

export async function submitWindowCloseSettled(store: Store, request: Submit) {
  return closeSettledOutcome(await windowCatalog(store).dispatch(request));
}

export async function closeThisSettledQuestion(store: Store, question: Question) {
  const report = windowApprovalFailure(store);
  const outcome = await submitWindowCloseSettled(store, {
    name: 'CloseThisQuestion', input: { dealId: question.dealId, questionId: question.id },
  });
  if (outcome.kind === 'failed') report(outcome);
  if (outcome.kind === 'checklist-unavailable') store.toast(outcome.message, 'warn');
  if (outcome.kind === 'changed') {
    store.toast(`Q${question.n}’s item is no longer settled, so it was not closed`, 'warn');
  }
}
