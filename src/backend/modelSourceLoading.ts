// Load model-store files without treating a stopped checklist as a document failure.
import { excludedSources, recordUploadLoss } from './checklistLosses';
import { checklistRun, isChecklistRefusal } from './checklistRunState';
import { errorText, fail, ok, resultError } from '../domain/result';
import type { AiService } from '../ports';
import type { AiOptions } from './ai';
import { failure } from './aiFailure';
import type { DocRecord } from './documents';
import { sha256 } from '../domain/sha256';
import type { WantedDoc } from './storeKeeper';
import type { SourceRecord } from './sourceRecord';
import { noted } from '../ports/errorNotes';
import { MissingSourceRead, unavailableSource } from './presence';
import type { AgentKit, Sent } from './agentKit';
import { cutPages, type PageRange } from './pdfSections';
import type { ModelService } from './service';
import { projectsWorkbook } from './workbookReads';
import { isStorableWorkbook } from './modelDocuments';
import type { WorkbookPage } from './modelWorkbook';
import { prepareSources, sourceKey, type MissingSource } from './presentSources';

type ModelSource = Pick<DocRecord, 'docId'> & { workbook?: WorkbookPage; section?: PageRange };
type KeepFailure = (what: string, id: string, error: unknown) => void;

export function wantedWorkbook(doc: WantedDoc, page?: WorkbookPage): WantedDoc {
  // Whole coverage from an unprojected upload has no replacement attachment text.
  if (!page || (page.whole && !page.text)) return doc;
  const bytes = new TextEncoder().encode(page.text);
  return {
    ...doc, ...(page.partial && { variant: sha256(bytes) }), uploadName: `${doc.name}.txt`, read: () => bytes,
    size: undefined,
    source: workbookRecipe(doc.source, page, sha256(bytes)),
  };
}

/** #411: the text is read again from the workbook by the range it was cut at, and must still hash the same */
function workbookRecipe(source: SourceRecord | undefined, page: WorkbookPage, textHash: string) {
  const { range } = page;
  if (!source) return undefined;   // an outline with no range is read again with the same default read, and hashed
  const cut = range && { sheet: range.sheet, rows: range.rows, columns: range.columns };
  return { ...source, workbook: { ...cut, textHash } };
}

/** #49: A section of a PDF is its own stored file, keyed by a hash of its pages, cut from the verified bytes. */
export function wantedSection(doc: WantedDoc, section?: PageRange): WantedDoc {
  if (!section) return doc;
  return {
    ...doc, variant: sha256(new TextEncoder().encode(`pages ${section.from}-${section.to}`)), size: undefined,
    source: doc.source && { ...doc.source, section },
    read: async () => cutPages(await doc.read(), section.from, section.to),
  };
}

/** A tool page is prepared from the same verified source bytes as a regular model upload. */
export function workbookSource(
  docs: Pick<AiOptions['docs'], 'wanted'>, prepare?: ModelService['prepareWorkbook'],
): AgentKit['prepareWorkbook'] {
  if (!prepare) return undefined;
  return async ({ dealId, rec }, options) => {
    const [wanted] = await docs.wanted(dealId, [rec.docId], 'model');
    if (!wanted) return fail({ kind: 'notFound', message: unavailableSource(rec.name) });
    const presence = await wanted.confirm?.([rec.docId]);
    const missing = presence?.missing.find(({ docId }) => docId === rec.docId);
    if (missing) return fail({ kind: 'notFound', message: missing.reason });
    try {
      return await prepare({ name: wanted.name, bytes: await wanted.read() }, options);
    } catch (error) {
      if (!(error instanceof MissingSourceRead)) throw error;
      return fail({ kind: 'notFound', message: errorText(error) });
    }
  };
}

export function modelSourceLoading(
  o: { docs: Pick<AiOptions['docs'], 'wanted'>; keeper: AiOptions['keeper'] }, keptFailure: KeepFailure,
) {
  /** Unavailable files do not hold up the other uploads in the same request (#417). */
  async function loadModelSources(
    dealId: string, docs: ModelSource[], model: string, mode: 'model' | 'plan' = 'model',
    missing?: MissingSource,
  ): Promise<Record<string, string>> {
    if (!docs.length) return {};
    try {
      const losses = mode === 'model' ? checklistRun.getStore()?.losses : undefined;
      const selected = docs.map(({ docId }) => docId);
      const uploads = losses && excludedSources(losses, selected.map((docId) => sourceKey(dealId, docId)));
      const excluded = (docId: string) => !!uploads?.has(sourceKey(dealId, docId));
      const ids = selected.filter((docId) => !excluded(docId));
      if (!ids.length) return {};
      const workbooks = new Map(docs.map(({ docId, workbook }) => [docId, workbook]));
      const sources = await o.docs.wanted(dealId, ids, mode);
      const sections = new Map(docs.map(({ docId, section }) => [docId, section]));
      const wanted = sources.map((doc) =>
        wantedSection(wantedWorkbook(doc, workbooks.get(doc.docId)), sections.get(doc.docId)));
      return await o.keeper.ensure(wanted, losses && ((doc, reason) => {
        recordUploadLoss(losses, sourceKey(dealId, doc.docId), { kind: 'upload', name: doc.name, reason });
        keptFailure('sending documents', dealId, reason);
      }), losses && excluded, model, (rec, reason) => missing?.({ dealId, rec }, reason));
    } catch (error) {
      if (isChecklistRefusal(error)) throw error;
      keptFailure('sending documents', dealId, error);
      throw error;
    }
  }

  /** Finding verification uses unsent ids to identify required files it cannot send. */
  async function sendable(
    dealId: string, docs: DocRecord[], model: string, unsent: string[], prepareWorkbook: AgentKit['prepareWorkbook'],
  ): Promise<DocRecord[]> {
    // Direct workbook preparation verifies and uploads the selected rows during dispatch.
    const ordinary = docs.filter((doc) => !projectsWorkbook({ prepareWorkbook }, doc));
    const ids = await loadModelSources(dealId, ordinary, model, 'plan');
    unsent.push(...ordinary.filter(({ docId }) => !ids[docId]).map(({ docId }) => docId));
    return docs.filter(({ docId }) => !unsent.includes(docId));
  }
  return { load: loadModelSources, sendable };
}

// #1739: Preview supplies the source bytes without adding an attachment to the deal.
export async function issuesListFile(
  o: Pick<AiOptions, 'docs' | 'keeper' | 'service'>, keptFailure: KeepFailure, missingSource: MissingSource,
  input: Parameters<NonNullable<AiService['issuesList']>>[0], model: string,
) {
  const { dealId, doc, bytes } = input;
  const kept = bytes ? keptPreview(o.docs, doc.doc, bytes) : undefined;
  const release = () => kept && kept.release();
  const record: Sent = {
    dealId, rec: { docId: doc.docId, name: doc.doc, rel: doc.doc, folder: '', hash: '', size: bytes?.length ?? 0 },
  };
  try {
    const shown = bytes && o.docs.wantedPreview?.(doc, bytes);
    const preview = shown && kept ? { ...shown, source: previewSource(kept.file, doc) } : shown;
    const sources = bytes ? (preview ? [preview] : []) : await o.docs.wanted(dealId, [doc.docId], 'model');
    const prepare = issueWorkbookReader(sources[0], o.service.prepareWorkbook);
    const page = prepare && await prepare(record);
    if (page && !page.ok) throw resultError(page.error);
    const send = (workbook?: WorkbookPage) => sendIssuesListPage(o.keeper, sources, record, model, !!bytes, workbook);
    const file = await send(page?.value);
    if (file) return ok({ ...file, prepare, send, release });
    const cause = `${doc.doc} left this PC's copy or is not available here.`;
    release();
    missingSource({ dealId, rec: doc }, cause);
    return fail({ kind: 'failed', message: 'The file could not be read', cause });
  } catch (error) {
    release();
    keptFailure('sending issues list', doc.docId, error);
    return failure(error, 'The file could not be read');
  }
}

/** The preview's kept file; without one the preview is still read, only a lost file is not put back (#411). */
function keptPreview(docs: Pick<AiOptions['docs'], 'keepPreviewFile'>, name: string, bytes: Uint8Array) {
  try {
    return docs.keepPreviewFile?.(name, bytes);
  } catch (error) {
    noted(error, 'keeping the issues-list preview file');
    return undefined;
  }
}

function previewSource(file: string, doc: { docId: string; doc: string }): SourceRecord {
  return { from: { file, name: doc.doc }, docId: doc.docId };
}

function issueWorkbookReader(source: WantedDoc | undefined, prepare?: ModelService['prepareWorkbook']) {
  if (!source || !isStorableWorkbook(source.name)) return;
  return workbookSource({ wanted: async () => [source] }, prepare);
}

async function sendIssuesListPage(
  keeper: AiOptions['keeper'], sources: WantedDoc[], record: Sent, model: string,
  preview: boolean, workbook?: WorkbookPage,
) {
  const wanted = sources.map((source) => wantedWorkbook(source, workbook));
  const { rec } = record;
  const doc = { ...record, workbook };
  const file = (await keeper.ensure(wanted, undefined, undefined, model))[rec.docId];
  if (!file) return;
  const preparation = preview ? undefined : prepareSources([{ ...doc, file }]);
  return { files: [file], preparation, sent: [doc] };
}

export function sightedRecords(
  docs: Pick<AiOptions['docs'], 'records' | 'sightedForModel'>, dealId: string, records = docs.records(dealId),
) {
  const sighted = docs.sightedForModel?.(dealId, records.map(({ docId }) => docId));
  return sighted ? records.filter(({ docId }) => sighted.has(docId)) : records;
}
