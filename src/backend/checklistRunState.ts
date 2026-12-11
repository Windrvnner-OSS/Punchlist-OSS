import { AsyncLocalStorage } from 'node:async_hooks';
import type { SourceLossLedger } from './checklistLosses';

/** Stop state and source losses shared only by the checklist tasks dispatched by one round share. */
export interface ChecklistRunStop {
  refusal?: Error;
  losses?: SourceLossLedger;
  keep(error: Error): void;
}

export const checklistRun = new AsyncLocalStorage<ChecklistRunStop>();

/** #417: Pending rows can be written after leaving the share's dispatch scope. */
export function checklistLossesForContext(): () => SourceLossLedger {
  let ledger: SourceLossLedger | undefined;
  return () => {
    ledger ??= checklistRun.getStore()?.losses;
    if (!ledger) throw new Error('Checklist source losses require an active run ledger.');
    return ledger;
  };
}

export const checklistRefusal = () => checklistRun.getStore()?.refusal;

/** Only the recorded refusal may pass unchanged through catches that normally classify or log failures. */
export const isChecklistRefusal = (error: unknown) => error !== undefined && error === checklistRefusal();

/** Checked at dispatch, including retries that were already waiting. */
export function requireRunningChecklist(): void {
  const error = checklistRefusal();
  if (error) throw error;
}
