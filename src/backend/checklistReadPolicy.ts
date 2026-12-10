import type { DocRecord } from './documents';

export type ChosenRecords = ReadonlyMap<string, readonly DocRecord[]>;

export type ChecklistAttemptPolicy = { holdBeforeAsk: boolean };
export type ChecklistReadPolicy = {
  attempt: ChecklistAttemptPolicy;
  continueChosen: boolean;
  requireComplete: boolean;
};

export const requiredChecklistRead: ChecklistReadPolicy = {
  attempt: { holdBeforeAsk: true }, continueChosen: true, requireComplete: true,
};
export const optionalChecklistRead: ChecklistReadPolicy = {
  attempt: { holdBeforeAsk: false }, continueChosen: false, requireComplete: false,
};
