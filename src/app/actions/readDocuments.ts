/** The documents a deal's findings cite, and one of them by its id, handed back as data (#1616). */
import { z } from 'zod';
import { docKey } from '../../domain/model';
import { fail, notFound } from '../../domain/result';
import { defineAction } from '../action';
import { dealFindings } from '../state';
import type { Store } from '../store';
import { dealField, pageField, paged, readDeal } from './reads';

/** a document a finding cites, with the ids of the findings that cite it */
export type CitedDocument = { docId: string; doc: string; findings: string[] };

/** The deal's cited documents (no port lists its folder), sorted by name and then id; each finding is listed once. */
function citedDocuments(store: Store, dealId: string): CitedDocument[] {
  const byId = new Map<string, CitedDocument>();
  const seen = new Map<string, Set<string>>(); // docId to the finding ids already listed for it
  for (const finding of dealFindings(store.get(), dealId)) {
    for (const source of finding.sources) {
      const row = byId.get(docKey(source)) ?? { docId: docKey(source), doc: source.doc, findings: [] };
      const listed = seen.get(row.docId) ?? new Set<string>();
      if (!listed.has(finding.id)) row.findings.push(finding.id);
      listed.add(finding.id);
      seen.set(row.docId, listed);
      byId.set(row.docId, row);
    }
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...byId.values()].sort((a, b) => compare(a.doc, b.doc) || compare(a.docId, b.docId));
}

export const ListDocuments = defineAction({
  name: 'ListDocuments',
  description: "List the documents cited by a deal's findings, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    return { ok: true, value: paged(citedDocuments(store, deal.value.id), input.page, (row) => row.doc) };
  },
});

export const GetDocument = defineAction({
  name: 'GetDocument',
  description: "Read one document cited by a deal's findings by its id",
  confirms: false,
  input: z.object({ deal: dealField, document: z.string().min(1).describe("A cited document's id") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const found = citedDocuments(store, deal.value.id).find((row) => row.docId === input.document);
    return found ? { ok: true, value: found } : fail(notFound('Document not found', input.document));
  },
});
