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
import { MissingSourceRead, unavailableSource } from './presence';
import type { AgentKit } from './agentKit';
import type { ModelService } from './service';
import { isStorableWorkbook } from './modelDocuments';
import type { WorkbookPage } from './modelWorkbook';
import { prepareSources, sourceKey, type MissingSource } from './presentSources';

type ModelSource = Pick<DocRecord, 'docId'> & { workbook?: WorkbookPage };
type KeepFailure = (what: string, id: string, error: unknown) => void;

function wantedWorkbook(doc: WantedDoc, page?: WorkbookPage): WantedDoc {
  // Whole coverage from an unprojected upload has no replacement attachment text.
  if (!page || (page.whole && !page.text)) return doc;
  const bytes = new TextEncoder().encode(page.text);
  return {
    ...doc, ...(page.partial && { variant: sha256(bytes) }), uploadName: `${doc.name}.txt`, read: () => bytes,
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
      const wanted = sources.map((doc) => wantedWorkbook(doc, workbooks.get(doc.docId)));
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
    dealId: string, docs: DocRecord[], model: string, unsent?: string[],
  ): Promise<DocRecord[]> {
    // Plan the finding read before dispatch so it never judges on partial required evidence.
    const ids = await loadModelSources(dealId, docs, model, 'plan');
    unsent?.push(...docs.filter(({ docId }) => !ids[docId]).map(({ docId }) => docId));
    return docs.filter(({ docId }) => !!ids[docId]);
  }
  return { load: loadModelSources, sendable };
}

/** An issues list is read in one call with no range tools, so a workbook goes whole, never paged (#2248). */
async function wholeWorkbookSource(doc: WantedDoc, prepare?: ModelService['prepareWorkbook']): Promise<WantedDoc> {
  if (!prepare || !isStorableWorkbook(doc.name)) return doc;
  const page = await prepare({ name: doc.name, bytes: await doc.read() }, undefined, true);
  if (!page.ok) throw resultError(page.error);
  const bytes = new TextEncoder().encode(page.value.text);
  return { ...doc, variant: sha256(bytes), uploadName: `${doc.name}.txt`, read: () => bytes };
}

// #1739: Preview supplies the source bytes without adding an attachment to the deal.
export async function issuesListFile(
  o: Pick<AiOptions, 'docs' | 'keeper' | 'service'>, keptFailure: KeepFailure, missingSource: MissingSource,
  input: Parameters<NonNullable<AiService['issuesList']>>[0], model: string,
) {
  const { dealId, doc, bytes } = input;
  try {
    const preview = bytes && o.docs.wantedPreview?.(doc, bytes);
    const sources = bytes ? (preview ? [preview] : []) : await o.docs.wanted(dealId, [doc.docId], 'model');
    const wanted = await Promise.all(sources.map((source) => wholeWorkbookSource(source, o.service.prepareWorkbook)));
    const file = (await o.keeper.ensure(wanted, undefined, undefined, model))[doc.docId];
    if (!file) {
      const cause = `${doc.doc} left this PC's copy or is not available here.`;
      missingSource({ dealId, rec: doc }, cause);
      return fail({ kind: 'failed', message: 'The file could not be read', cause });
    }
    const preparation = bytes ? undefined : prepareSources([{ dealId, rec: doc, file }]);
    return ok({ files: [file], preparation });
  } catch (error) {
    keptFailure('sending issues list', doc.docId, error);
    return failure(error, 'The file could not be read');
  }
}
