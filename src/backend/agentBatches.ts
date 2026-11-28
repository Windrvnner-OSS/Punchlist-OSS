import type { AgentKit, DealDoc } from './agentKit';
import type { DocRecord } from './documents';

/** the documents in one batch and the positions of its first and last requests */
export type Batch = { first: number; last: number; recs: DealDoc[] };
/** whether two documents are the same document of the same deal */
export const sameDoc = (a: { dealId: string; rec: DocRecord }, b: { dealId: string; rec: DocRecord }) =>
  a.dealId === b.dealId && a.rec.docId === b.rec.docId;

/**
 * Group a blackline with its full clean-draft chain. Start a new batch before a group that would overflow the current
 * batch. A group too large for one call gets its own batch so the sender can account for every omitted file (#1430).
 * Each batch keeps the positions of the first and last requests it covers.
 */
export function batchesOf(todo: DealDoc[], cleanDrafts: AgentKit['cleanDrafts'], width: number): Batch[] {
  const batches: Batch[] = [];
  const cleansOf = new Map<string, Map<string, DocRecord>>();
  for (let i = 0; i < todo.length; i++) {
    const doc = todo[i];
    const group = draftChain(doc, cleanDrafts, cleansOf);
    let current = batches.at(-1);
    const notIn = (batch: Batch) => group.filter((file) => !batch.recs.some((other) => sameDoc(other, file)));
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

/** Existing clean-draft links in prerequisite order, using each deal's pairs once. */
function draftChain(doc: DealDoc, cleanDrafts: AgentKit['cleanDrafts'],
  cleansOf: Map<string, Map<string, DocRecord>>): DealDoc[] {
  if (!cleanDrafts) return [doc];
  let cleans = cleansOf.get(doc.dealId);
  if (!cleans) {
    cleans = cleanDrafts(doc.dealId);
    cleansOf.set(doc.dealId, cleans);
  }
  const chain = [doc.rec];
  const seen = new Set([doc.rec.docId]);
  for (let clean = cleans.get(doc.rec.docId); clean; clean = cleans.get(clean.docId)) {
    if (seen.has(clean.docId)) return [doc];
    seen.add(clean.docId);
    chain.push(clean);
  }
  return chain.reverse().map((rec) => ({ dealId: doc.dealId, rec }));
}
