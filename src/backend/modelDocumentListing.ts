import { failureText } from '../domain/result';
import { isModelSheet, isStorableWorkbook } from './modelDocuments';
import { wholeWorkbookPage, workbookRemainders } from './modelWorkbook';
import { checklistRun } from './checklistRunState';
import { excludedSources } from './checklistLosses';
import { chatAttachments } from './chatAttachments';
import { noted } from '../ports/errorNotes';
import type { DealDoc, Sent, WorkbookProjection } from './agentKit';
import type { WorkbookPage } from './modelWorkbook';
import type { DocRecord } from './documents';
import type { ChangeShare } from './limits';
import type { Family } from './families';
import type { Against } from './blacklines';
import { docHandle } from './recordIds';
import { visibleFamily } from './familyClues';
import {
  familyPresencePart, prepareSources, presentSources, sourceKey,
  type ConfirmPresent, type ListingPart, type MissingSource, type PreparedSource,
} from './presentSources';

interface Kinds {
  pairs: ReadonlyMap<string, string | null | false>;
  against: ReadonlyMap<string, Against>;
  candidates: ReadonlyMap<string, Family[]>;
}

type ListingDoc = DocRecord & { workbook?: WorkbookPage };
type RetryPath = (doc: DealDoc) => string;
interface ListingPort {
  confirm?: ConfirmPresent;
  projectWorkbook?: WorkbookProjection;
  missing: MissingSource;
  load(dealId: string, docs: ListingDoc[], model: string, mode: 'model', missing: MissingSource):
    Promise<Record<string, string>>;
  describe(dealId: string, ids: string[]): void;
  records(dealId: string): DocRecord[];
  path(dealId: string): (doc: DocRecord) => string;
  room(dealId: string): string;
  kinds(dealId: string, docs: DocRecord[]): Kinds;
  shut(dealId: string): { has(docId: string): boolean };
  annotations(dealId: string, doc: DocRecord, id: string, share: ChangeShare): Promise<string[]>;
  blackline(
    doc: Sent, attached: Sent[], cleanId: string | null | false, against: Against,
    handle: (doc: Sent) => string, retryPath: RetryPath, hasCandidates: boolean,
  ): string;
}

interface Listing {
  files: string[];
  lines: string[];
  got: Sent[];
  handles: Set<string>;
  sources: PreparedSource[];
  parts: ListingPart[];
  unavailable: Map<string, string>;
}

interface DealListing {
  id: string;
  ids: Record<string, string>;
  attached: Sent[];
  records: Map<string, DocRecord>;
  kinds: Kinds;
  hidden: { has(id: string): boolean };
  families: Set<Family>;
  handle: (id: string) => string;
  retryPath: RetryPath;
  share: ChangeShare;
  chatEvidence: boolean;
  workbookRanges: boolean;
}

function byDeal(sent: Sent[]): Map<string, Sent[]> {
  const deals = new Map<string, Sent[]>();
  for (const doc of sent) {
    const group = deals.get(doc.dealId) ?? [];
    group.push(doc);
    deals.set(doc.dealId, group);
  }
  return deals;
}

export function modelDocumentListing(port: ListingPort) {
  return async (sent: Sent[], spansDeals: boolean, share: ChangeShare, retryPath: RetryPath, model: string,
    chatEvidence = false, projectWorkbook?: WorkbookProjection) => {
    const comparisonNotices: string[] = [];
    const out: Listing = {
      files: [], lines: [], got: [], handles: new Set(), sources: [], parts: [], unavailable: new Map(),
    };
    // The passages this request lists are counted afresh (#1381).
    share.listed = 0;
    for (const [id, mine] of byDeal(sent)) {
      const ready = await projectWorkbooks(mine, out, port.missing, projectWorkbook ?? port.projectWorkbook);
      await listDeal(port, {
        id, mine: ready, model, chatEvidence, spansDeals, retryPath, share, workbookRanges: !!projectWorkbook,
      }, out, comparisonNotices);
    }
    const listing = [...out.lines, ...comparisonNotices].join('\n');
    const losses = checklistRun.getStore()?.losses;
    const keys = losses ? out.sources.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)) : [];
    const excluded = losses && excludedSources(losses, keys);
    const preparation = prepareSources(out.sources, listing, out.parts, excluded, out.unavailable);
    return { files: out.files, preparation, listing, got: out.got, listedHandles: [...out.handles], comparisonNotices };
  };
}

async function projectWorkbooks(docs: Sent[], out: Listing, missing: MissingSource, project?: WorkbookProjection) {
  if (!project) return docs;
  const ready: Sent[] = [];
  for (const doc of docs) {
    if (doc.workbook || !isStorableWorkbook(doc.rec.name)) {
      ready.push(doc);
      continue;
    }
    const workbook = await project(doc);
    if (workbook.ok) {
      ready.push({ ...doc, workbook: workbook.value });
    } else {
      out.sources.push(doc);
      const reason = failureText(workbook.error);
      out.unavailable.set(sourceKey(doc.dealId, doc.rec.docId), reason);
      missing(doc, reason);
    }
  }
  return ready;
}

async function listDeal(
  port: ListingPort,
  input: {
    id: string; mine: Sent[]; model: string; chatEvidence: boolean;
    spansDeals: boolean; retryPath: RetryPath; share: ChangeShare; workbookRanges: boolean;
  },
  out: Listing,
  comparisonNotices: string[],
) {
  const { id, mine, model, chatEvidence, spansDeals, retryPath, share } = input;
  const docs = mine.map(({ rec, workbook }) => workbook ? { ...rec, workbook } : rec);
  const ids = await port.load(id, docs, model, 'model', (source, reason) => {
    out.unavailable.set(sourceKey(source.dealId, source.rec.docId), reason);
  });
  // Retain unopened identities so dispatch can name them and refuse a read with no evidence (#417).
  out.sources.push(...mine.filter(({ rec }) => !ids[rec.docId]));
  const loaded = mine.filter(({ rec }) => ids[rec.docId]);
  if (loaded.length) port.describe(id, loaded.map(({ rec }) => rec.docId));
  const known = port.records(id);
  const records = new Map(known.map((rec) => [rec.docId, rec]));
  const kinds = port.kinds(id, known);
  const attached = chatEvidence ? chatAttachments(mine, ids, kinds.pairs, retryPath, records, comparisonNotices)
    : loaded;
  if (!attached.length) return;
  const deal: DealListing = {
    id, ids, attached, records, kinds, hidden: kinds.candidates.size ? port.shut(id) : new Set(),
    workbookRanges: input.workbookRanges,
    families: new Set(), handle: (docId) => docHandle({ dealId: id, rec: { docId } }, spansDeals),
    retryPath, share, chatEvidence,
  };
  for (const doc of attached) await listDocument(port, deal, doc, out);
  for (const family of deal.families) listFamily(deal, family, port.room(id), out);
}

async function listDocument(port: ListingPort, deal: DealListing, doc: Sent, out: Listing) {
  const rec = deal.records.get(doc.rec.docId) ?? doc.rec;
  const id = deal.handle(rec.docId);
  const file = deal.ids[rec.docId];
  const annotations = await readPresentAnnotations(port, doc, rec, id, deal.share, (source, reason) => {
    out.unavailable.set(sourceKey(source.dealId, source.rec.docId), reason);
    port.missing(source, reason);
  });
  if (!annotations) {
    // Keep the source identity so dispatch can refuse a conversation that already saw the document (#417).
    out.sources.push(doc);
    return;
  }
  const pages = rec.pages ? ` (${rec.pages} pages)` : '';
  const lines = [`${id}: ${port.path(deal.id)(rec)}${pages}`];
  // A draft's pages show its tracked changes as markup.
  if (rec.tracked) {
    lines.push(`  ${id} has ${rec.tracked} tracked changes. Its pages show them as markup, `
      + 'so its wording is proposed, not agreed.');
  }
  lines.push(...annotations);
  if (deal.workbookRanges && doc.workbook?.remaining.length) {
    lines.push(`Rectangles not shown for ${id}:`, ...workbookRemainders(id, doc.workbook));
  }
  if (deal.kinds.pairs.has(rec.docId)) lines.push(listBlackline(port, deal, doc, out));
  const text = lines.join('\n');
  out.lines.push(text);
  out.files.push(file);
  // Unprojected spreadsheet uploads carry the full grid (or the original CSV text).
  const sent = !doc.workbook && isModelSheet(rec.name) ? { ...doc, workbook: wholeWorkbookPage() } : doc;
  out.got.push(sent);
  out.sources.push({ ...sent, file, listing: text, requires: cleanDependency(deal, rec) });
}

function cleanDependency(deal: DealListing, comparison: DocRecord): PreparedSource['requires'] {
  const cleanId = deal.kinds.pairs.get(comparison.docId);
  if (!cleanId) return undefined;
  const sent = deal.attached.find(({ rec }) => rec.docId === cleanId);
  const clean = deal.records.get(cleanId) ?? sent?.rec;
  if (!clean) return undefined;
  return { docId: cleanId, name: clean.name, dependent: comparison.name, attach: deal.chatEvidence || !!sent };
}

/** The store can reuse a cached file id, but local annotations still need the original document (#417). */
async function readPresentAnnotations(
  port: ListingPort, doc: Sent, rec: DocRecord, id: string, share: ChangeShare, missing: MissingSource,
): Promise<string[] | undefined> {
  if (!rec.tracked && !rec.comments && !rec.notes) return [];
  const present = async () => (await presentSources(port.confirm, [doc], missing)).length > 0;
  if (!await present()) return undefined;
  try {
    return await port.annotations(doc.dealId, rec, id, share);
  } catch (error) {
    if (await present()) throw error;
    noted(error, `reading annotations for ${rec.name}`);
    return undefined;
  }
}

function listBlackline(port: ListingPort, deal: DealListing, doc: Sent, out: Listing): string {
  const { docId } = doc.rec;
  const { kinds } = deal;
  const families = (kinds.candidates.get(docId) ?? [])
    .filter(({ drafts }) => drafts.some((draft) => !deal.hidden.has(draft.docId)));
  for (const family of families) deal.families.add(family);
  const cleanId = kinds.pairs.get(docId) ?? null;
  const clean = cleanId ? deal.records.get(cleanId) : undefined;
  const render = (id: typeof cleanId) => port.blackline(
    doc, deal.attached, id, kinds.against.get(docId) ?? 'own',
    (sent) => deal.handle(sent.rec.docId), deal.retryPath, families.length > 0,
  );
  const text = render(cleanId);
  if (clean) {
    out.sources.push({ dealId: deal.id, rec: clean });
    out.parts.push({
      text,
      project: (gone) => gone.has(sourceKey(deal.id, clean.docId)) ? render(null) : text,
    });
  }
  return text;
}

function listFamily(deal: DealListing, family: Family, room: string, out: Listing): void {
  const shown = visibleFamily(family, deal.hidden);
  const { sources, part } = familyPresencePart(deal.id, shown, deal.records, deal.handle, room);
  for (const { rec } of sources) out.handles.add(deal.handle(rec.docId));
  out.sources.push(...sources);
  out.lines.push(part.text);
  out.parts.push(part);
}
