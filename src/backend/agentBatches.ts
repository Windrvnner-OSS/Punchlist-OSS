import type { AgentKit, DealDoc } from './agentKit';
import type { DocRecord } from './documents';
import type { Page } from '../domain/page';

/** one document of the list at its place (from 1), with the records it is read with (its clean draft, if any) */
type Unit = { at: number; recs: DealDoc[] };
/** the documents in one batch and the positions of its first and last requests, and the units they are made of */
export type Batch = { first: number; last: number; recs: DealDoc[]; units: Unit[] };
/** whether two documents are the same document of the same deal */
type DocumentKey = { dealId: string; rec: Pick<DocRecord, 'docId'> };
export const sameDoc = (a: DocumentKey, b: DocumentKey) =>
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
      current = { first: i + 1, last: i + 1, recs: [], units: [] };
      batches.push(current);
    }
    current.recs.push(...notIn(current));
    current.units.push({ at: i + 1, recs: pair });
    current.last = i + 1;
  }
  return batches;
}

/** A listed clean draft travels at the position of the first listed member of its pair. */
export function pairedBatchesOf(todo: DealDoc[], cleanDrafts: NonNullable<AgentKit['cleanDrafts']>, width: number) {
  const blacklineFor = new Map<string, Map<string, DealDoc>>();
  const cleansOf = new Map<string, Map<string, DocRecord>>();
  for (const doc of todo) {
    const [clean] = withCleanDraft(doc, cleanDrafts, cleansOf);
    if (!clean) continue;
    const pairs = blacklineFor.get(doc.dealId) ?? new Map<string, DealDoc>();
    if (!pairs.has(clean.rec.docId)) pairs.set(clean.rec.docId, doc);
    blacklineFor.set(doc.dealId, pairs);
  }
  const units = new Set(todo.map((doc) => blacklineFor.get(doc.dealId)?.get(doc.rec.docId) ?? doc));
  return batchesOf([...units], (dealId) => cleansOf.get(dealId)!, width);
}

/**
 * A batch the service refused as too long, in two halves by unit, so that a blackline stays with its clean draft; each
 * half has its own first and last place. Nothing when the batch is one unit: it cannot be made smaller (#451).
 */
export function splitBatch(batch: Batch): Batch[] {
  if (batch.units.length < 2) return [];
  const half = Math.ceil(batch.units.length / 2);
  return [batch.units.slice(0, half), batch.units.slice(half)].map(batchOfUnits);
}

/** the batch of some neighboring units: a record two of them share (a listed clean draft) is held once */
export function batchOfUnits(units: Unit[]): Batch {
  const recs: DealDoc[] = [];
  for (const rec of units.flatMap((unit) => unit.recs)) {
    if (!recs.some((held) => sameDoc(held, rec))) recs.push(rec);
  }
  return { first: units[0].at, last: units[units.length - 1].at, recs, units };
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

/** Skip a paired comparison if its identified clean draft is unavailable (#1430). */
export function missingCleanDraft(
  draft: string | null | false | undefined, available: (id: string) => boolean,
): draft is string {
  return typeof draft === 'string' && !available(draft);
}
