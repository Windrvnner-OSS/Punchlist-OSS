import type { AgentKit, DealDoc } from './agentKit';
import type { DocRecord } from './documents';
import type { Page } from './recordSearch';

/** the documents in one batch and the positions of its first and last requests */
export type Batch = { first: number; last: number; recs: DealDoc[] };
/** whether two documents are the same document of the same deal */
export const sameDoc = (a: { dealId: string; rec: DocRecord }, b: { dealId: string; rec: DocRecord }) =>
  a.dealId === b.dealId && a.rec.docId === b.rec.docId;

/**
 * Documents in their order cut into batches of `width` each, one call each: a blackline goes with its clean draft
 * (which may be outside the list), and a batch it would overflow ends where it is, so the next one starts with the
 * pair. Each batch keeps the places in the list of the first and last document it reads. A folder read's batches, and
 * the pages of the chat's document search (agentSearch.ts).
 */
export function batchesOf(todo: DealDoc[], cleanDrafts: AgentKit['cleanDrafts'], width: number): Batch[] {
  const batches: Batch[] = [];
  const cleansOf = new Map<string, Map<string, DocRecord>>();
  for (let i = 0; i < todo.length; i++) {
    const doc = todo[i];
    const pair = [...withCleanDraft(doc, cleanDrafts, cleansOf), doc];
    let current = batches.at(-1);
    const notIn = (batch: Batch) => pair.filter((p) => !batch.recs.some((y) => sameDoc(y, p)));
    const full = !!current && current.recs.length > 0 && current.recs.length + notIn(current).length > width;
    if (!current || full) {
      current = { first: i + 1, last: i + 1, recs: [] };
      batches.push(current);
    }
    current.recs.push(...notIn(current));
    current.last = i + 1;
  }
  return batches;
}

/** a document's clean draft, when it is a blackline that has one; each deal's pairs looked up once (`cleansOf`) */
function withCleanDraft(doc: DealDoc, cleanDrafts: AgentKit['cleanDrafts'],
  cleansOf: Map<string, Map<string, DocRecord>>): DealDoc[] {
  if (!cleanDrafts) return [];
  let cleans = cleansOf.get(doc.dealId);
  if (!cleans) {
    cleans = cleanDrafts(doc.dealId);
    cleansOf.set(doc.dealId, cleans);
  }
  const clean = cleans.get(doc.rec.docId);
  return clean ? [{ dealId: doc.dealId, rec: clean }] : [];
}

/**
 * Page `page` (from 1) of a document ranking: one call's batch of it, cut as a folder read's batches are. The pages of
 * the chat's document search and of the check agent's `find`.
 */
export function findPage(
  ranking: DealDoc[], page: number, width: number, cleanDrafts?: AgentKit['cleanDrafts'],
): Page<DealDoc> {
  const batches = batchesOf(ranking, cleanDrafts, width);
  return { items: batches[page - 1]?.recs ?? [], page, pages: batches.length, total: ranking.length };
}
