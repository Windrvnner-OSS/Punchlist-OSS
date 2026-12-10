// Load model-store files without treating a stopped checklist as a document failure.
import { recordUploadLoss } from './checklistLosses';
import { checklistRun, isChecklistRefusal } from './checklistRunState';
import { fail, ok } from '../domain/result';
import type { AiService } from '../ports';
import type { AiOptions } from './ai';
import { failure, namedFailure } from './aiFailure';
import type { DocRecord } from './documents';
import { prepareSources, sourceKey, type MissingSource } from './presentSources';

type KeepFailure = (what: string, id: string, error: unknown) => void;

export function modelSourceLoading(o: Pick<AiOptions, 'docs' | 'keeper'>, keptFailure: KeepFailure) {
  /** Unavailable files do not hold up the other uploads in the same request (#417). */
  async function loadModelSources(
    dealId: string, docs: DocRecord[], model: string, mode: 'model' | 'plan' = 'model',
  ): Promise<Record<string, string>> {
    if (!docs.length) return {};
    try {
      const losses = mode === 'model' ? checklistRun.getStore()?.losses : undefined;
      const excluded = (docId: string) => !!losses?.has(sourceKey(dealId, docId));
      const ids = docs.map(({ docId }) => docId).filter((docId) => !excluded(docId));
      if (!ids.length) return {};
      const wanted = await o.docs.wanted(dealId, ids, mode);
      return await o.keeper.ensure(wanted, losses && ((doc, error) => {
        const reason = namedFailure(error, model);
        recordUploadLoss(losses, sourceKey(dealId, doc.docId), { kind: 'upload', name: doc.name, reason });
        keptFailure('sending documents', dealId, reason);
      }), losses && excluded);
    } catch (error) {
      if (isChecklistRefusal(error)) throw error;
      const named = namedFailure(error, model);
      keptFailure('sending documents', dealId, named);
      throw named;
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

// #1739: Preview supplies the source bytes without adding an attachment to the deal.
export async function issuesListFile(
  o: Pick<AiOptions, 'docs' | 'keeper'>, keptFailure: KeepFailure, missingSource: MissingSource,
  input: Parameters<NonNullable<AiService['issuesList']>>[0], model: string,
) {
  const { dealId, doc, bytes } = input;
  try {
    const preview = bytes && o.docs.wantedPreview?.(doc, bytes);
    const wanted = bytes ? (preview ? [preview] : []) : await o.docs.wanted(dealId, [doc.docId], 'model');
    const file = (await o.keeper.ensure(wanted))[doc.docId];
    if (!file) {
      const cause = `${doc.doc} left this PC's copy or is not available here.`;
      missingSource({ dealId, rec: doc }, cause);
      return fail({ kind: 'failed', message: 'The file could not be read', cause });
    }
    const preparation = bytes ? undefined : prepareSources([{ dealId, rec: doc, file }]);
    return ok({ files: [file], preparation });
  } catch (error) {
    const named = namedFailure(error, model);
    keptFailure('sending issues list', doc.docId, named);
    return failure(named, 'The file could not be read');
  }
}
