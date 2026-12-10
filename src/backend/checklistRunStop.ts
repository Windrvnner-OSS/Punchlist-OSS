import { causeOf, namedFailure } from './aiFailure';
import { isGenericRefusal } from './modelError';
import { checklistRun, checklistRefusal, isChecklistRefusal } from './checklistRunState';

/** The connector already retried. A generic refusal is not eligible for an outer retry. */
export function keepChecklistRefusal(error: unknown, model: string): Error | undefined {
  const run = checklistRun.getStore();
  if (!run || run.refusal || !isGenericRefusal(error)) return;
  const named = namedFailure(error, model) as Error;
  // An immutable error may need a wrapper, which must also stop the outer retry.
  run.refusal = named === error ? error : Object.assign(named, { retryable: false });
  run.keep(run.refusal);
  return run.refusal;
}

/** Independent evidence notices still belong to the item when the run stops. */
export const checklistWeakWhy = (error: Error, reply: { away?: boolean; reason?: string }) =>
  [causeOf(error), reply.away ? reply.reason : undefined].filter(Boolean).join(' ');

/** An upload waiting on the store may stop while another agent's result is being placed. */
export async function loadWhileChecklistRuns<T>(load: () => Promise<T>): Promise<T | undefined> {
  if (checklistRefusal()) return undefined;
  try {
    return await load();
  } catch (error) {
    // The first refusal is already in the run and its failure log.
    if (!isChecklistRefusal(error)) throw error;
    return undefined;
  }
}
