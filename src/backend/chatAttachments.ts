import { cleanIdOf, type ComparisonPairs } from './blacklines';
import { asData } from './documentData';
import { missingCleanDraft } from './agentBatches';
import type { DealDoc, Sent } from './agentKit';
import type { DocRecord } from './documents';

/**
 * The documents of one deal that chat sends: those the store holds, less a comparison paired with an unavailable
 * clean draft, which is withheld and named in `comparisonNotices` (#1430).
 */
export function chatAttachments(
  mine: Sent[], ids: Record<string, string>, pairs: ComparisonPairs,
  retryPath: (doc: DealDoc) => string, records: Map<string, DocRecord>, comparisonNotices: string[],
  shut?: ReadonlyMap<string, string>,
): Sent[] {
  return mine.filter((doc) => {
    const pair = pairs.get(doc.rec.docId);
    if (pair === null) return false;
    const clean = cleanIdOf(pair);
    if (!missingCleanDraft(clean, (id) => !!ids[id])) return !!ids[doc.rec.docId];
    const record = records.get(clean);
    const name = retryPath(doc);
    const draft = shut?.has(clean) ? 'The clean draft is in a closed folder.'
      : record ? retryPath({ dealId: doc.dealId, rec: record }) : clean;
    comparisonNotices.push(`Comparison not read:\n${asData(name)}\nUnavailable clean draft:\n${asData(draft)}`);
    return false;
  });
}
