import type { CloseOutcome } from './commands/closeSettled';
import type { Store } from './store';
import { windowApprovalFailure, windowCatalog } from './windowCatalog';

export async function closeSettledSelection(
  store: Store, dealId: string, questionIds: string[], base?: 'bulk',
): Promise<CloseOutcome> {
  const request = { name: 'CloseSettledQuestions' as const, input: { dealId, questionIds }, base };
  const report = windowApprovalFailure(store);
  const result = await windowCatalog(store).dispatch(request);
  if (result.ok && result.value.kind === 'command') return { kind: 'closed' };
  const outcome = result.ok && result.value.kind === 'closeSettledRefused' ? result.value.outcome : {
    kind: 'failed' as const, message: result.ok ? 'The questions were not closed' : result.error.message,
  };
  if (base !== 'bulk' && outcome.kind === 'failed') report({ kind: 'failed', message: outcome.message });
  return outcome;
}
