import type { CloseOutcome } from './commands/closeSettled';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';

export async function closeSettledSelection(
  store: Store, dealId: string, questionIds: string[], base?: 'bulk',
): Promise<CloseOutcome> {
  const request = { name: 'CloseSettledQuestions' as const, input: { dealId, questionIds }, base };
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok) return { kind: 'failed', message: result.error.message };
  if (result.value.kind === 'command') return { kind: 'closed' };
  if (result.value.kind === 'closeSettledRefused') return result.value.outcome;
  return { kind: 'failed', message: 'The questions were not closed' };
}
