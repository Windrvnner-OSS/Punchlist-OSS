import type { ApplyChecklistImport } from './actions/checklistImport';
import { ReviewChecklistImport } from './actions/checklistReview';
import type { Review } from './checklistImport';
import type { ChecklistChoices } from './checklistKept';
import { checklistReadingData, type ChecklistReadingData } from './checklistReadingData';
import { reviewedListRevisions, type ListTarget } from './checklistReview';
import type { ChecklistText } from './listRead';
import type { ChecklistMapping } from '../domain/checklistImport';
import type { ListReading } from '../domain/listRead';
import { fail, ok, rejected } from '../domain/result';
import type { Store } from './store';
import type { ImportTable } from './transfer';
import { isPosition } from './actions/importParts';

/** What the window sends the review action and applies from it, so it shares the actions' path (#1657). */
interface ReviewSource {
  text: ChecklistText | null;
  table: ImportTable | null;
  reads: ListReading | null;
  byColumns: boolean;
  mapping: ChecklistMapping;
}

function acceptedSource({ text, table }: ReviewSource): ChecklistReadingData['source'] | undefined {
  if (table) return { kind: 'file', file: table.name, columns: table.columns, rows: table.rows };
  if (!text) return;
  return text.name ? { kind: 'file', file: text.name, text: text.raw } : { kind: 'paste', text: text.raw };
}

function reviewReading(source: ReviewSource) {
  const captured = acceptedSource(source);
  if (!captured) return;
  if (source.byColumns) {
    if ('rows' in captured) return { source: { ...captured, mapping: source.mapping } };
    return;
  }
  if (source.reads) return checklistReadingData(captured, source.reads);
}

export async function reviewChecklistSource(
  store: Store, source: ReviewSource, target: ListTarget, choices: ChecklistChoices,
) {
  const reading = reviewReading(source);
  if (!reading) return fail(rejected('The checklist source has no reading to review'));
  const { askSame, askReword, bringIn } = choices;
  const result = await ReviewChecklistImport.run(store, {
    layer: target.layer, name: target.name, reading, askSame, askReword,
    bringIn: source.byColumns ? [] : [...bringIn],
  });
  if (!result.ok) return result;
  return ok({ review: result.value.review, checked: new Set(result.value.useReword) });
}

export function checklistApplyInput(review: Review, target: ListTarget, file: string, choices: ChecklistChoices) {
  const remove = [...choices.remove].filter((at) => isPosition(at, review.items.length));
  const revisions = reviewedListRevisions(review, target, new Set(remove));
  if (!revisions) return;
  const reworded = new Set(review.rewords.map(({ at }) => at));
  const useReword = [...choices.useReword].filter((at) => isPosition(at, review.items.length) && reworded.has(at));
  return {
    layer: target.layer, name: target.name, file, items: review.items, rewords: review.rewords,
    remove, useReword, revisions,
  } satisfies Parameters<typeof ApplyChecklistImport.run>[1];
}
