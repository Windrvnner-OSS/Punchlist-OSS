import { keptDrafts } from './keptText';

export type MergeSide = 'app' | 'log';
export type MergeFields = Record<string, MergeSide>;

type SavedSides = MergeFields | { newer: MergeFields };

function isFields(value: unknown): value is MergeFields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((side) => side === 'app' || side === 'log');
}

function isSavedSides(value: unknown): value is SavedSides {
  return isFields(value) || (!!value && typeof value === 'object' && 'newer' in value && isFields(value.newer));
}

let sides: Map<string, SavedSides> | undefined;
export const mergeSides = () => sides ??= keptDrafts('qa-merge-sides', isSavedSides);

export function mergeFields(saved: SavedSides | undefined): MergeFields {
  if (saved && typeof saved.newer === 'object') return saved.newer;
  return saved as MergeFields | undefined ?? {};
}

export function settleMergeSides(questionId: string, shown: MergeFields, before: SavedSides | undefined) {
  const sides = mergeSides();
  const current = sides.get(questionId);
  if (!current) return;
  const fields = mergeFields(current);
  const acknowledged = current === before && Object.keys(fields).length === Object.keys(shown).length
    && Object.entries(fields).every(([field, side]) => shown[field] === side);
  if (acknowledged) sides.delete(questionId);
  else sides.set(questionId, { newer: fields });
}

export function clearResolvedSides(questionId: string) {
  if (typeof mergeSides().get(questionId)?.newer !== 'object') mergeSides().delete(questionId);
}
