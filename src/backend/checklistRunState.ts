/** The stop state of a checklist run, shared by its checklist dispatches. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SourceLossLedger } from './checklistLosses';

/** D3: Shared only by the checklist tasks dispatched by one round share. */
export interface ChecklistRunStop {
  refusal?: Error;
  losses?: SourceLossLedger;
  keep(error: Error): void;
}

export const checklistRun = new AsyncLocalStorage<ChecklistRunStop>();

export const checklistRefusal = () => checklistRun.getStore()?.refusal;

/** Only the recorded refusal may pass unchanged through catches that normally classify or log failures. */
export const isChecklistRefusal = (error: unknown) => error !== undefined && error === checklistRefusal();

/** Checked at dispatch, including retries that were already waiting. */
export function requireRunningChecklist(): void {
  const error = checklistRefusal();
  if (error) throw error;
}
