import type { DocRecord } from './documents';

export type ChosenRecords = ReadonlyMap<string, readonly DocRecord[]>;

export type ActualReads = ReadonlyMap<string, ReadonlySet<string>>;

export type PlannedIds = ReadonlyMap<string, ReadonlySet<string>>;

export type ChecklistAttemptPolicy = {
  holdBeforeAsk: boolean;
  recordReplyLossNotices?: true;
  requireOwnSurvivor?: true;
  onReplyLoss: 'legacy-group' | 'legacy-empty' | 'withhold';
  requiredPlaceIds?: PlannedIds;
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

export const narrowChecklistPlace = (requiredPlaceIds: PlannedIds): ChecklistReadPolicy => ({
  ...optionalChecklistRead,
  continueChosen: true,
  attempt: { holdBeforeAsk: false, onReplyLoss: 'withhold', recordReplyLossNotices: true, requiredPlaceIds },
});

/** #417: Require a surviving source chosen by the row so pooled peer evidence cannot carry it alone. */
export function withOwnSurvivor(policy: ChecklistReadPolicy): ChecklistReadPolicy {
  return { ...policy, attempt: { ...policy.attempt, requireOwnSurvivor: true } };
}
