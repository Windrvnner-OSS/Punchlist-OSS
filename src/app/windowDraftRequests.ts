import { shownDraftBase, type DraftAcceptanceBase } from './draftAcceptanceBase';
import type { Question } from '../domain/model';
import type { Store } from './store';
import { windowApprovalFailure, windowCatalog } from './windowCatalog';

/** The Q&A panel shows the draft once its request starts and observes its later result in state. */
export function requestDraft(store: Store, { dealId, id: questionId }: Pick<Question, 'dealId' | 'id'>): void {
  const report = windowApprovalFailure(store);
  void windowCatalog(store).dispatch({ name: 'RequestQuestionDraft', input: { dealId, questionId } }).then((result) => {
    if (!result.ok && !('reason' in result.error && result.error.reason === 'busy')) report(result.error);
  });
}

type DraftReplacement = { typed: string; over: string; elsewhere: boolean; base?: DraftAcceptanceBase };

export async function useQuestionDraft(store: Store, question: Question, replacement?: DraftReplacement) {
  if (replacement?.elsewhere) return { kind: 'responseChanged' as const };
  const base = replacement?.base ?? shownDraftBase(store.get(), question);
  if (!base) return { kind: 'refused' as const, message: 'There is no draft to take' };
  const input = {
    dealId: question.dealId, questionId: question.id,
    replacement: replacement ? { typed: replacement.typed, over: replacement.over } : undefined,
  };
  const result = await windowCatalog(store).dispatch({ name: 'AcceptDraft', input, base });
  if (!result.ok) return { kind: 'refused' as const, message: result.error.message };
  const outcome = result.value;
  if (outcome.kind === 'command') return { kind: 'accepted' as const, opId: outcome.opId };
  if (outcome.kind === 'draftAcceptanceRefused') {
    return outcome.refusal === 'refused' ? { kind: outcome.refusal, message: outcome.message }
      : { kind: outcome.refusal };
  }
  return { kind: 'refused' as const, message: 'The draft wasn’t used' };
}
