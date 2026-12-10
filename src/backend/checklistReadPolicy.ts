import type { DocRecord } from './documents';

export type ChosenRecords = ReadonlyMap<string, readonly DocRecord[]>;

export type ChecklistAttemptPolicy = {
  holdBeforeAsk: boolean;
  recordReplyLossNotices?: true;
  onReplyLoss: 'legacy-group' | 'legacy-empty';
};
export type ChecklistReadPolicy = {
  attempt: ChecklistAttemptPolicy;
  continueChosen: boolean;
  requireComplete: boolean;
};

export const requiredChecklistRead: ChecklistReadPolicy = {
  attempt: { holdBeforeAsk: true, onReplyLoss: 'legacy-group' }, continueChosen: true, requireComplete: true,
};
export const optionalChecklistRead: ChecklistReadPolicy = {
  attempt: { holdBeforeAsk: false, onReplyLoss: 'legacy-empty' }, continueChosen: false, requireComplete: false,
};

export const narrowChecklistPlace: ChecklistReadPolicy = {
  ...optionalChecklistRead,
  attempt: { ...optionalChecklistRead.attempt, recordReplyLossNotices: true },
};
