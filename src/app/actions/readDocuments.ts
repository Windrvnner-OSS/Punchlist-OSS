/** Every document in a deal's data room, and one of them by its id, handed back as data (#1616). */
import { z } from 'zod';
import { docKey } from '../../domain/model';
import { byName } from '../../domain/order';
import { fail, notFound, ok, rejected, type Result } from '../../domain/result';
import type { DocListing, DocPlaceRef, DraftRef } from '../../ports';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealFindings } from '../state';
import type { Store } from '../store';
import { dealField, pageField, paged, readDeal } from './reads';

/** a document of the data room, with the folder and page count the backend lists and the findings that cite it */
type DocumentRow = {
  docId: string;
  doc: string;
  folder?: string;
  pages?: number;
  /** set when the service rejected the document on every try, or its file could not be opened (#1661) */
  unreadable?: DocListing['unreadable'];
  state?: DocListing['state'];
  findings: string[];
};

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
    const { docId, name: doc, folder, pages, unreadable, state } = entry;
    const findings = [...(cited.get(docId)?.findings ?? [])];
    rows.set(docId, {
      docId, doc, folder, ...(state ? { state } : {}),
      ...(pages === undefined ? {} : { pages }), ...(unreadable ? { unreadable } : {}), findings,
    });
  }
  for (const [docId, entry] of cited) {
    if (!rows.has(docId)) rows.set(docId, { docId, doc: entry.doc, findings: [...entry.findings] });
  }
  return [...rows.values()].sort((a, b) => byName(a.doc, b.doc) || byName(a.docId, b.docId));
}

/** The deal's documents; a backend that cannot list them is refused, and a list that rejects is a failed read. */
async function dealDocuments(store: Store, dealId: string, includeGone?: string): Promise<Result<DocumentRow[]>> {
  const list = store.services.docs.list?.bind(store.services.docs);
  if (!list) return fail(rejected('The backend does not offer this'));
  const listed = await settled(() => includeGone ? list(dealId, includeGone) : list(dealId));
  return listed.ok ? ok(mergeDocuments(store, dealId, listed.value)) : listed;
}

/** a document row with every place it sits in and whether this PC's store holds its file */
type PlacedDocument = DocumentRow & { places: DocPlaceRef[]; cached: boolean };

/** The rows with their places and cached state; a read that fails is a failed read, not a document with no places. */
async function placed(store: Store, dealId: string, rows: DocumentRow[]): Promise<Result<PlacedDocument[]>> {
  const docs = store.services.docs;
  const cached = await settled(() => docs.cached());
  if (!cached.ok) return cached;
  const inStore = new Set(cached.value);
  const out: PlacedDocument[] = [];
  for (const row of rows) {
    const places = await settled(() => docs.places(dealId, row.docId));
    if (!places.ok) return places;
    out.push({ ...row, places: places.value, cached: inStore.has(row.docId) });
  }
  return ok(out);
}

export const ListDocuments = defineAction({
  name: 'ListDocuments',
  description: "List every document in a deal's data room, a page at a time, with local presence, read state "
    + "and citing findings",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const documents = await dealDocuments(store, deal.value.id);
    if (!documents.ok) return documents;
    const page = paged(documents.value, input.page);
    const items = await placed(store, deal.value.id, page.items);
    return items.ok ? ok({ ...page, items: items.value }) : items;
  },
});

/**
 * A document the data room no longer lists, as a chat or Q&A citation can still name it: it is read by its id, named by
 * a place or draft that still knows it, and not found only when nothing does (#1739).
 */
async function unlistedDocument(store: Store, dealId: string, docId: string): Promise<Result<DocumentRow>> {
  const docs = store.services.docs;
  const places = await settled(() => docs.places(dealId, docId));
  if (!places.ok) return places;
  const drafts = await settled(() => docs.drafts(dealId, docId));
  if (!drafts.ok) return drafts;
  const name = places.value[0]?.name ?? drafts.value.find((draft) => draft.docId === docId)?.doc;
  return name === undefined ? fail(notFound('Document not found', docId)) : ok({ docId, doc: name, findings: [] });
}

export const GetDocument = defineAction({
  name: 'GetDocument',
  description: "Read one document in a deal's data room by its id, with local presence, read state and citing findings",
  confirms: false,
  input: z.object({ deal: dealField, document: z.string().min(1).describe("A document's id") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const documents = await dealDocuments(store, deal.value.id, input.document);
    if (!documents.ok) return documents;
    const listed = documents.value.find((row) => row.docId === input.document);
    const found = listed ? ok(listed) : await unlistedDocument(store, deal.value.id, input.document);
    if (!found.ok) return found;
    const row = await placed(store, deal.value.id, [found.value]);
    if (!row.ok) return row;
    const drafts = await settled(() => store.services.docs.drafts(deal.value.id, found.value.docId));
    return drafts.ok ? ok<PlacedDocument & { drafts: DraftRef[] }>({ ...row.value[0], drafts: drafts.value }) : drafts;
  },
});
