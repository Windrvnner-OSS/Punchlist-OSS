import { causeOf, namedFailure } from './aiFailure';
import { isGenericRefusal } from './modelError';
import { checklistRun } from './checklistRunState';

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
export const checklistWeakWhy = (error: Error, reply: { interrupted?: boolean; away?: boolean; reason?: string }) =>
  reply.interrupted && reply.reason
    ? reply.reason
    : [causeOf(error), reply.away ? reply.reason : undefined].filter(Boolean).join(' ');
