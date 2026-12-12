import { checklistRun } from './checklistRunState';
import { excludedSources } from './checklistLosses';
import { chatAttachments } from './chatAttachments';
import { noted } from '../ports/errorNotes';
import type { DealDoc, Sent } from './agentKit';
import type { DocRecord } from './documents';
import { backingLabel } from './familyClues';
import type { ChangeShare } from './limits';
import { cleanIdOf, type Against, type ComparisonPairs } from './blacklines';
import { docHandle } from './recordIds';
import {
  prepareSources, presentSources, sourceKey,
  type ListingPart, type ConfirmPresent, type MissingSource, type PreparedSource,
} from './presentSources';

interface Kinds {
  pairs: ComparisonPairs;
  against: ReadonlyMap<string, Against>;
}

type RetryPath = (doc: DealDoc) => string;
interface ListingPort {
  confirm?: ConfirmPresent;
  missing: MissingSource;
  load(dealId: string, docs: DocRecord[], model: string, mode: 'model', missing: MissingSource):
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
  retryPath: RetryPath;
  share: ChangeShare;
  chatEvidence: boolean;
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
    chatEvidence = false) => {
    const comparisonNotices: string[] = [];
    const out: Listing = { files: [], lines: [], got: [], sources: [], parts: [], handles: [], unavailable: new Map() };
    // The passages this request lists are counted afresh (#1381).
    share.listed = 0;
    for (const [id, mine] of byDeal(sent)) {
      await listDeal(port, { id, mine, model, chatEvidence, spansDeals, retryPath, share }, out, comparisonNotices);
    }
    const listing = [...out.lines, ...comparisonNotices].join('\n');
    const losses = checklistRun.getStore()?.losses;
    const keys = losses ? out.sources.map(({ dealId, rec }) => sourceKey(dealId, rec.docId)) : [];
    const excluded = losses && excludedSources(losses, keys);
    const preparation = prepareSources(out.sources, listing, out.parts, excluded, out.unavailable);
    return { files: out.files, preparation, listing, got: out.got, listedHandles: out.handles, comparisonNotices };
  };
}

async function listDeal(
  port: ListingPort,
  input: {
    id: string; mine: Sent[]; model: string; chatEvidence: boolean;
    spansDeals: boolean; retryPath: RetryPath; share: ChangeShare;
  },
  out: Listing,
  comparisonNotices: string[],
) {
  const { id, mine, model, chatEvidence, spansDeals, retryPath, share } = input;
  const shut = chatEvidence ? closedChatDocs(port, id, mine) : undefined;
  const visible = shut?.size ? mine.filter(({ rec }) => !shut.has(rec.docId)) : mine;
  const ids = await port.load(id, visible.map(({ rec }) => rec), model, 'model', (source, reason) => {
    out.unavailable.set(sourceKey(source.dealId, source.rec.docId), reason);
  });
  // Retain unopened identities so dispatch can name them and refuse a read with no evidence (#417).
  out.sources.push(...visible.filter(({ rec }) => !ids[rec.docId]));
  const loaded = visible.filter(({ rec }) => ids[rec.docId]);
  if (loaded.length) port.describe(id, loaded.map(({ rec }) => rec.docId));
  const gone = port.gone?.(id) ?? [];
  const known = port.records(id);
  const records = new Map([...gone, ...known].map((rec) => [rec.docId, rec]));
  const kinds = port.kinds(id, known);
  const attached = chatEvidence
    ? chatAttachments(mine, ids, kinds.pairs, retryPath, records, comparisonNotices, shut)
    : loaded;
  if (!attached.length) return;
  const deal: DealListing = {
    id, ids, attached, records, kinds, gone: new Set(gone.map(({ docId }) => docId)),
    handle: (docId) => docHandle({ dealId: id, rec: { docId } }, spansDeals),
    retryPath, share, chatEvidence,
  };
  for (const doc of attached) await listDocument(port, deal, doc, out);
}

/** Check the clean dependency even when it is not among the requested files (#1430). */
function closedChatDocs(port: ListingPort, dealId: string, docs: Sent[]) {
  if (!port.shut) return undefined;
  const { pairs } = port.kinds(dealId, port.records(dealId));
  const ids = new Set(docs.map(({ rec }) => rec.docId));
  for (const { rec } of docs) {
    const clean = cleanIdOf(pairs.get(rec.docId));
    if (clean) ids.add(clean);
  }
  return port.shut(dealId, [...ids]);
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
  const pair = deal.kinds.pairs.get(rec.docId);
  const backing = doc.reportBacking ?? (pair && typeof pair === 'object' ? pair : undefined);
  if (backing) {
    lines.push(`  ${id}: ${backingLabel(backing.scope)}. Cite it as comparison-backed evidence.`);
    const original = backing.original && deal.attached.find(({ rec }) => rec.docId === backing.original);
    if (original && deal.ids[original.rec.docId]) {
      lines.push(`  Original context: ${deal.handle(original.rec.docId)}.`);
    }
  } else if (deal.kinds.pairs.has(rec.docId)) {
    lines.push(listBlackline(port, deal, doc, out));
  }
  const text = lines.join('\n');
  out.lines.push(text);
  out.files.push(file);
  out.got.push(doc);
  out.handles.push(id);
  const requires = backing ? undefined : cleanDependency(deal, rec);
  out.sources.push({ ...doc, file, listing: text, requires });
}

function cleanDependency(deal: DealListing, comparison: DocRecord): PreparedSource['requires'] {
  const cleanId = cleanIdOf(deal.kinds.pairs.get(comparison.docId));
  if (!cleanId || (!deal.chatEvidence && deal.gone.has(cleanId))) return undefined;
  const sent = deal.attached.find(({ rec }) => rec.docId === cleanId);
  const clean = deal.records.get(cleanId) ?? sent?.rec;
  return {
    docId: cleanId, name: clean?.name ?? cleanId, dependent: comparison.name,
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
  const clean = cleanId ? deal.records.get(cleanId) : undefined;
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
    const path = deal.retryPath({ dealId: deal.id, rec: clean });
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
