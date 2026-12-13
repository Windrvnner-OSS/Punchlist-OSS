import { failureText } from '../domain/result';
import { isModelSheet, isStorableWorkbook } from './modelDocuments';
import { wholeWorkbookPage, workbookRemainders } from './modelWorkbook';
import { checklistRun } from './checklistRunState';
import { excludedSources } from './checklistLosses';
import { chatAttachments } from './chatAttachments';
import { noted } from '../ports/errorNotes';
import type { DealDoc, Sent, WorkbookProjection } from './agentKit';
import type { WorkbookPage } from './modelWorkbook';
import type { PageRange } from './pdfSections';
import type { DocRecord } from './documents';
import { backingLabel } from './familyClues';
import type { ChangeShare } from './limits';
import { cleanIdOf, type Against, type ComparisonPairs } from './blacklines';
import type { StoredComparison } from './familyJournal';
import { docHandle, type ListedRef, pathWithHandle } from './recordIds';
import {
  prepareSources, presentSources, sourceKey,
  type ListingPart, type ConfirmPresent, type MissingSource, type PreparedSource,
} from './presentSources';

interface Kinds {
  pairs: ComparisonPairs;
  against: ReadonlyMap<string, Against>;
  comparisons?: readonly StoredComparison[];
  alternatives?: ReadonlyMap<string, string[]>;
  resolve?(loaded: ReadonlySet<string>): Pick<Kinds, 'pairs' | 'comparisons'>;
}

type ListingDoc = DocRecord & { workbook?: WorkbookPage; section?: PageRange };
type RetryRef = (doc: DealDoc) => ListedRef;
interface ListingPort {
  confirm?: ConfirmPresent;
  projectWorkbook?: WorkbookProjection;
  missing: MissingSource;
  load(dealId: string, docs: ListingDoc[], model: string, mode: 'model', missing: MissingSource):
    Promise<Record<string, string>>;
  describe(dealId: string, ids: string[]): void;
  records(dealId: string): DocRecord[];
  shut?(dealId: string, docIds: string[]): ReadonlyMap<string, string>;
  path(dealId: string): (doc: DocRecord) => string;
  gone?(dealId: string): DocRecord[];
  kinds(dealId: string, docs: DocRecord[]): Kinds;
  annotations(dealId: string, doc: DocRecord, id: string, share: ChangeShare): Promise<string[]>;
  pipeline: 'A' | 'B';
}

interface Listing {
  files: string[];
  lines: string[];
  got: Sent[];
  sources: PreparedSource[];
  parts: ListingPart[];
  handles: string[];
  unavailable: Map<string, string>;
}

interface DealListing {
  id: string;
  ids: Record<string, string>;
  attached: Sent[];
  records: Map<string, DocRecord>;
  kinds: Kinds;
  gone: Set<string>;
  handle: (id: string) => string;
  retryRef: RetryRef;
  share: ChangeShare;
  chatEvidence: boolean;
  shut?: ReadonlyMap<string, string>;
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
  return async (sent: Sent[], spansDeals: boolean, share: ChangeShare, retryRef: RetryRef, model: string,
    chatEvidence = false, projectWorkbook?: WorkbookProjection) => {
    const comparisonNotices: string[] = [];
    const out: Listing = { files: [], lines: [], got: [], sources: [], parts: [], handles: [], unavailable: new Map() };
    // The passages this request lists are counted afresh (#1381).
    share.listed = 0;
    for (const [id, mine] of byDeal(sent)) {
      await listDeal(port, {
        id, mine, model, chatEvidence, spansDeals, retryRef, share, projectWorkbook,
      }, out, comparisonNotices);
    }
    const listing = [...out.lines, ...comparisonNotices].join('\n');
    const losses = checklistRun.getStore()?.losses;
    const keys = losses ? out.sources.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)) : [];
    const excluded = losses && excludedSources(losses, keys);
    const preparation = prepareSources(out.sources, listing, out.parts, excluded, out.unavailable);
    return { files: out.files, preparation, listing, got: out.got, listedHandles: out.handles, comparisonNotices };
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
    spansDeals: boolean; retryRef: RetryRef; share: ChangeShare; projectWorkbook?: WorkbookProjection;
  },
  out: Listing,
  comparisonNotices: string[],
) {
  const { id, mine, model, chatEvidence, spansDeals, retryRef, share } = input;
  const known = port.records(id);
  let kinds = port.kinds(id, known);
  const records = new Map([...(port.gone?.(id) ?? []), ...known].map((rec) => [rec.docId, rec]));
  const originals = comparisonContext(mine, kinds.pairs);
  const cleanIds = mine.flatMap(({ rec }) => cleanIdOf(kinds.pairs.get(rec.docId)) ?? []);
  const copies = new Set(mine.flatMap(({ rec }) => kinds.alternatives?.get(rec.docId) ?? []));
  const sourceIds = new Set([...mine.map(({ rec }) => rec.docId), ...originals, ...cleanIds, ...copies]);
  const shut = port.shut?.(id, [...sourceIds]);
  const accessible = mine.filter(({ rec }) => !shut?.has(rec.docId) && kinds.pairs.get(rec.docId) !== null);
  const project = input.projectWorkbook ?? port.projectWorkbook;
  const requested = await projectWorkbooks(accessible, out, port.missing, project);
  const context = known.filter(({ docId }) => originals.has(docId) && !shut?.has(docId));
  const first = new Map(context.map((rec) => [rec.docId, { dealId: id, rec }]));
  for (const doc of requested) first.set(doc.rec.docId, doc);
  let visible = comparisonOrder(first, kinds);
  const wanted = new Map(visible.map(({ rec, workbook, section }) =>
    [rec.docId, { ...rec, ...(workbook && { workbook }), ...(section && { section }) }]));
  for (const rec of known) {
    if (copies.has(rec.docId) && !shut?.has(rec.docId) && !wanted.has(rec.docId)) wanted.set(rec.docId, rec);
  }
  const ids = await port.load(id, [...wanted.values()], model, 'model', (source, reason) => {
    out.unavailable.set(sourceKey(source.dealId, source.rec.docId), reason);
  });
  // #2098 A failed load can leave another verified rendition in this request.
  if (kinds.resolve && (copies.size || visible.some(({ rec }) => !ids[rec.docId]))) {
    const loaded = new Set([...wanted.keys()].filter((key) => ids[key]));
    kinds = { ...kinds, ...kinds.resolve(loaded) };
    const selected = new Map(visible.map((doc) => [doc.rec.docId, doc]));
    for (const doc of requested) {
      const pair = kinds.pairs.get(doc.rec.docId);
      const key = pair && typeof pair === 'object' ? pair.originalDocId : cleanIdOf(pair);
      const rec = key && copies.has(key) && wanted.get(key);
      if (rec && ids[rec.docId] && !selected.has(rec.docId)) selected.set(rec.docId, { dealId: id, rec });
    }
    visible = comparisonOrder(selected, kinds);
  }
  // Retain unopened identities so dispatch can name them and refuse a read with no evidence (#417).
  out.sources.push(...visible.filter(({ rec }) => !ids[rec.docId]));
  const loaded = visible.filter(({ rec }) => ids[rec.docId]);
  if (loaded.length) port.describe(id, loaded.map(({ rec }) => rec.docId));
  const gone = port.gone?.(id) ?? [];
  const attached = chatEvidence
    ? chatAttachments(visible, ids, kinds.pairs, retryRef, records, comparisonNotices, shut)
    : loaded;
  if (!attached.length) return;
  const deal: DealListing = {
    id, ids, attached, records, kinds, gone: new Set(gone.map(({ docId }) => docId)),
    handle: (docId) => docHandle({ dealId: id, rec: { docId } }, spansDeals),
    retryRef, share, chatEvidence, shut, workbookRanges: !!input.projectWorkbook,
  };
  for (const doc of attached) await listDocument(port, deal, doc, out);
}

function comparisonContext(docs: Sent[], pairs: ComparisonPairs) {
  return new Set(docs.flatMap(({ rec }) => {
    const pair = pairs.get(rec.docId);
    return pair && typeof pair === 'object' && pair.originalDocId ? [pair.originalDocId] : [];
  }));
}

function comparisonOrder(docs: Map<string, Sent>, kinds: Kinds): Sent[] {
  const ordered: Sent[] = [];
  const byComparison = new Map(kinds.comparisons?.map((comparison) => [comparison.candidate, comparison]));
  const groups = new Map<string, StoredComparison[]>();
  const originals = new Map<string, string>();
  for (const comparison of byComparison.values()) {
    const { original, clean, bundle } = comparison;
    if (!original && !clean && !bundle) continue;
    // #2098 The batch may already have put the clean dependency ahead of its comparison.
    const dependency = cleanIdOf(kinds.pairs.get(comparison.candidate));
    if (original && dependency && docs.has(comparison.candidate)) originals.set(dependency, original);
    const group = JSON.stringify([original, clean, bundle]);
    const items = groups.get(group) ?? [];
    items.push(comparison);
    groups.set(group, items);
  }
  function add(id: string, paired = true) {
    const doc = docs.get(id);
    if (!doc) return;
    docs.delete(id);
    const details = byComparison.get(id);
    const pair = kinds.pairs.get(id);
    const cleanId = cleanIdOf(pair);
    const original = details?.original ?? originals.get(id);
    if (original) add(original);
    if (cleanId) add(cleanId);
    const group = details && groups.get(JSON.stringify([details.original, details.clean, details.bundle]));
    if (paired && group) {
      for (const member of group) {
        if (member.candidate === id) ordered.push(doc);
        else add(member.candidate, false);
      }
    } else ordered.push(doc);
  }
  for (const id of docs.keys()) add(id);
  return ordered;
}

/** #49: a section is listed with its pages, and the model is told its pages count from 1 in the file it has. */
function pagesText(rec: DocRecord, section?: PageRange): string {
  if (section) {
    const range = `pages ${section.from}-${section.to} of ${rec.pages}`;
    return ` (${range}; the file holds only these, and its pages are numbered from 1)`;
  }
  return rec.pages ? ` (${rec.pages} pages)` : '';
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
  const pages = pagesText(rec, doc.section);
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
  const pair = deal.kinds.pairs.get(rec.docId);
  const backing = doc.reportBacking ?? (pair && typeof pair === 'object'
    ? { scope: pair.scope, original: pair.originalDocId } : undefined);
  if (backing) {
    const readAs = 'Cite it as a comparison reading. It cannot by itself establish a finding or its closure.';
    lines.push(`  ${id}: ${backingLabel(backing.scope)}. ${readAs}`);
    if (deal.kinds.against.get(rec.docId) !== 'own') {
      lines.push('  The comparison does not establish that the marked differences are changes made in this deal.');
    }
    const original = backing.original && !deal.shut?.has(backing.original)
      && deal.attached.find(({ rec }) => rec.docId === backing.original);
    if (original && deal.ids[original.rec.docId]) {
      const text = `  Original context: ${deal.handle(original.rec.docId)}.`;
      lines.push(text);
      out.parts.push({ text, project: (gone) => gone.has(sourceKey(deal.id, original.rec.docId)) ? '' : text });
    }
  } else if (deal.kinds.pairs.has(rec.docId)) {
    const scope = deal.kinds.comparisons?.find(({ candidate }) => candidate === rec.docId)?.scope;
    if (scope) lines.push(`  ${id}: ${scope === 'full' ? 'Full comparison' : 'Changed pages only'}.`);
    lines.push(listBlackline(port, deal, doc, out));
  }
  const text = lines.join('\n');
  out.lines.push(text);
  out.files.push(file);
  // Unprojected spreadsheet uploads carry the full grid (or the original CSV text).
  const sent = !doc.workbook && isModelSheet(rec.name) ? { ...doc, workbook: wholeWorkbookPage() } : doc;
  out.got.push(sent);
  out.handles.push(id);
  const requires = backing ? undefined : cleanDependency(deal, rec);
  out.sources.push({ ...sent, file, listing: text, requires });
}

function cleanDependency(deal: DealListing, comparison: DocRecord): PreparedSource['requires'] {
  const cleanId = cleanIdOf(deal.kinds.pairs.get(comparison.docId));
  if (!cleanId || (!deal.chatEvidence && deal.gone.has(cleanId))) return undefined;
  const sent = deal.attached.find(({ rec }) => rec.docId === cleanId);
  const clean = deal.shut?.has(cleanId) ? undefined : deal.records.get(cleanId) ?? sent?.rec;
  return {
    docId: cleanId, name: clean?.name ?? 'Unavailable clean draft', dependent: comparison.name,
    attach: deal.chatEvidence || !!sent,
  };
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
  const cleanId = cleanIdOf(kinds.pairs.get(docId));
  const clean = cleanId && !deal.shut?.has(cleanId) ? deal.records.get(cleanId) : undefined;
  const render = (draft: DocRecord | undefined) =>
    blacklineLine(deal, doc, draft, kinds.against.get(docId) ?? 'unknown', port.pipeline);
  const text = render(clean);
  if (clean && !deal.gone.has(clean.docId)) {
    out.sources.push({ dealId: deal.id, rec: clean });
    out.handles.push(deal.handle(clean.docId));
    out.parts.push({ text, project: (gone) => gone.has(sourceKey(deal.id, clean.docId)) ? render(undefined) : text });
  }
  return text;
}

/** The clean draft governs the deal's terms. The marked comparison is cited only as a reading of changes. */
function blacklineLine(
  deal: DealListing, doc: Sent, clean: DocRecord | undefined, against: Against, pipeline: ListingPort['pipeline'],
): string {
  const id = deal.handle(doc.rec.docId);
  const of = blacklineSource(deal, clean);
  const sees = pipeline === 'A'
    ? ' Its strike-through and colors may not come through to you, so deleted words can read as if they were kept: '
      + 'be careful which wording is the new one.'
    : ' Struck-through words are deleted and colored words are inserted.';
  const provenance = against === 'own' ? '' : unknownProvenance(id, !!clean);
  const compared = against === 'own' ? 'drafts' : 'documents';
  return `  ${id} is a blackline: a comparison of two ${compared} with the changes marked, made by a comparison `
    + `tool; ${of}. Read ${id} only for what changed, and give each change as what ${id} appears to show, citing `
    + `its page.${sees}${provenance}`;
}

function blacklineSource(deal: DealListing, clean: DocRecord | undefined): string {
  if (!clean) {
    return "no clean draft is available here. What it shows is not confirmed as the deal's terms: "
      + 'say so wherever you rely on it';
  }
  if (!deal.attached.some(({ rec }) => rec.docId === clean.docId)) {
    const path = pathWithHandle(deal.retryRef({ dealId: deal.id, rec: clean }));
    return `its clean draft is ${path}, which is not given here. The terms are what that clean draft says`;
  }
  const handle = deal.handle(clean.docId);
  return `its clean draft is ${handle}. ${handle} is what the deal's terms are`;
}

function unknownProvenance(id: string, paired: boolean): string {
  const comparison = paired
    ? ` ${id} compares its clean draft with another document, which may or may not be an earlier draft of this deal.`
    : ` What ${id} was compared against is not confirmed as an earlier draft of this deal.`;
  return comparison + ' Do not report a difference as a change made in this deal unless a draft of this deal shows it.'
    + ' By itself it never shows that a finding is put right or that its problem is back.';
}
