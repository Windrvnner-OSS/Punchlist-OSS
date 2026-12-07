import type { DocRecord } from './documents';
import { list } from './lenient';
import { labelProblem, outOfScope, outOfScopeNeed, type Place } from './partyScope';
import { sentAs } from './recordIds';

/**
 * What the check does with an "ok" once its places carry party labels (party scoping, docs/decisions.md "Deal
 * memory"): `weak` asks again or flags the item, `none` is a gap that names the documents, nothing means it stands.
 */
type Verdict =
  | { kind: 'weak'; why: string; said: { where: unknown[] }; reason: string }
  | { kind: 'none'; need: string };

/** why a look was not used: its places carry no party label, or the quick look named no document */
export const UNLABELED_REASONS = [
  'Its places were not labeled with the party their document is about.',
  'Its look named no document it rests on.',
];

type Shown = { dealId: string; rec: DocRecord };
type Where = (rec: DocRecord, dealId: string) => string;

/** the cited places that map to a document sent, with the party label the model gave each; unplaced ones left out */
export function citedLabels(cited: unknown, sent: readonly Shown[], where: Where, unplaced?: number[]): Place[] {
  return list(cited).flatMap((place, i) => {
    const c = place as { doc?: unknown; document?: unknown; about?: unknown } | null;
    if (unplaced?.includes(i + 1)) return [];
    const found = sentAs(c?.doc ?? c?.document, sent, where);
    return found ? [{ doc: found.rec.name, about: c?.about }] : [];
  });
}

/** the verdict on an "ok" from its places' labels; `needsPlaces`: the quick look, which must name its documents */
export function scopeVerdict(
  itemText: string, places: Place[], parties: string, needsPlaces = false,
): Verdict | undefined {
  if (needsPlaces && !places.length) {
    const why = 'Name the documents it rests on in "where".';
    return { kind: 'weak', why, said: { where: [] }, reason: UNLABELED_REASONS[1] };
  }
  const why = labelProblem(places);
  if (why) return { kind: 'weak', why, said: { where: places }, reason: UNLABELED_REASONS[0] };
  const others = outOfScope(parties, itemText, places);
  if (others) return { kind: 'none', need: outOfScopeNeed(parties, itemText, others) };
}
