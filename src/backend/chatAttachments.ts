import { cleanIdOf, type ComparisonPairs } from './blacklines';
import { asData, listedEntries } from './documentData';
import { missingCleanDraft } from './agentBatches';
import type { DealDoc, Sent } from './agentKit';
import type { DocRecord } from './documents';
import type { ListedRef } from './recordIds';

/** a listed document: its fenced path, as an entry by its id when the path is shared (#2020) */
const listedPath = ({ path, handle }: ListedRef) => listedEntries([{ text: path, handle }]);

/**
 * The documents of one deal that chat sends: those the store holds, less a comparison paired with an unavailable
 * clean draft, which is withheld and named in `comparisonNotices` (#1430).
 */
export function chatAttachments(
  mine: Sent[], ids: Record<string, string>, pairs: ComparisonPairs,
  retryRef: (doc: DealDoc) => ListedRef, records: Map<string, DocRecord>, comparisonNotices: string[],
  shut?: ReadonlyMap<string, string>,
): Sent[] {
  return mine.filter((doc) => {
    const pair = pairs.get(doc.rec.docId);
    if (pair === null) return false;
    const clean = cleanIdOf(pair);
    if (!missingCleanDraft(clean, (id) => !!ids[id])) return !!ids[doc.rec.docId];
    const record = records.get(clean);
    const name = listedPath(retryRef(doc));
    const draft = shut?.has(clean) ? asData('The clean draft is in a closed folder.')
      : listedPath(record ? retryRef({ dealId: doc.dealId, rec: record }) : { path: clean });
    comparisonNotices.push(`Comparison not read:\n${name}\nUnavailable clean draft:\n${draft}`);
    return false;
  });
}
