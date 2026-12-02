/** Every document in a deal's data room, and one of them by its id, handed back as data (#1616). */
import { z } from 'zod';
import { docKey } from '../../domain/model';
import { byName } from '../../domain/order';
import { fail, notFound, ok, rejected, type Result } from '../../domain/result';
import type { DocListing } from '../../ports';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealFindings } from '../state';
import type { Store } from '../store';
import { dealField, pageField, paged, readDeal } from './reads';

/** a document of the data room, with the folder and page count the backend lists and the findings that cite it */
export type DocumentRow = { docId: string; doc: string; folder?: string; pages?: number; findings: string[] };

/** The ids of the deal's findings that cite each document, once each, in the findings' order. */
function citations(store: Store, dealId: string): Map<string, { doc: string; findings: Set<string> }> {
  const cited = new Map<string, { doc: string; findings: Set<string> }>();
  for (const finding of dealFindings(store.get(), dealId)) {
    for (const source of finding.sources) {
      const entry = cited.get(docKey(source)) ?? { doc: source.doc, findings: new Set<string>() };
      entry.findings.add(finding.id);
      cited.set(docKey(source), entry);
    }
  }
  return cited;
}

/**
 * Every listed document, then each cited document the list lacks (named as its citation names it, in no folder), sorted
 * by name and then id (#1616). A listed name wins over a citation's.
 */
function mergeDocuments(store: Store, dealId: string, listed: DocListing[]): DocumentRow[] {
  const cited = citations(store, dealId);
  const rows = new Map<string, DocumentRow>();
  for (const entry of listed) {
    const { docId, name: doc, folder, pages } = entry;
    const findings = [...(cited.get(docId)?.findings ?? [])];
    rows.set(docId, { docId, doc, folder, ...(pages === undefined ? {} : { pages }), findings });
  }
  for (const [docId, entry] of cited) {
    if (!rows.has(docId)) rows.set(docId, { docId, doc: entry.doc, findings: [...entry.findings] });
  }
  return [...rows.values()].sort((a, b) => byName(a.doc, b.doc) || byName(a.docId, b.docId));
}

/** The deal's documents; a backend that cannot list them is refused, and a list that rejects is a failed read. */
async function dealDocuments(store: Store, dealId: string): Promise<Result<DocumentRow[]>> {
  const list = store.services.docs.list?.bind(store.services.docs);
  if (!list) return fail(rejected('The backend does not offer this'));
  const listed = await settled(() => list(dealId));
  return listed.ok ? ok(mergeDocuments(store, dealId, listed.value)) : listed;
}

export const ListDocuments = defineAction({
  name: 'ListDocuments',
  description: "List every document in a deal's data room, a page at a time, with the findings that cite each",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const documents = await dealDocuments(store, deal.value.id);
    return documents.ok ? ok(paged(documents.value, input.page)) : documents;
  },
});

export const GetDocument = defineAction({
  name: 'GetDocument',
  description: "Read one document in a deal's data room by its id, with the findings that cite it",
  confirms: false,
  input: z.object({ deal: dealField, document: z.string().min(1).describe("A document's id") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const documents = await dealDocuments(store, deal.value.id);
    if (!documents.ok) return documents;
    const found = documents.value.find((row) => row.docId === input.document);
    return found ? { ok: true, value: found } : fail(notFound('Document not found', input.document));
  },
});
