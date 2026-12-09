import { fail, ok } from '../domain/result';
import type { AiService } from '../ports';
import type { AiDocs, AiOptions } from './ai';
import { failure, namedFailure } from './aiFailure';
import type { DocRecord } from './documents';
import { prepareSources, type MissingSource } from './presentSources';

type KeepFailure = (what: string, id: string, error: unknown) => void;

export function modelSourceLoading(o: Pick<AiOptions, 'docs' | 'keeper'>, keptFailure: KeepFailure) {
  /** Unavailable files do not hold up the other uploads in the same request (#417). */
  async function loadModelSources(
    dealId: string, docs: DocRecord[], model: string, mode: 'model' | 'plan' = 'model',
  ): Promise<Record<string, string>> {
    if (!docs.length) return {};
    try {
      const wanted = await o.docs.wanted(dealId, docs.map(({ docId }) => docId), mode);
      return await o.keeper.ensure(wanted);
    } catch (error) {
      const named = namedFailure(error, model);
      keptFailure('sending documents', dealId, named);
      throw named;
    }
  }

  /** The unfitted ids are kept so a check can name the files that were not sent. */
  async function sendable(
    dealId: string, docs: DocRecord[], model: string, unsent?: string[],
  ): Promise<DocRecord[]> {
    // This planning step splits items that depend on closed folders before forming the actual model calls.
    const ids = await loadModelSources(dealId, docs, model, 'plan');
    unsent?.push(...docs.filter(({ docId }) => !ids[docId]).map(({ docId }) => docId));
    return docs.filter(({ docId }) => !!ids[docId]);
  }
  return { load: loadModelSources, sendable };
}

/** Use only this PC's standing sightings when ranking, without locating every candidate (#417). */
export function sightedRecords(docs: AiDocs, dealId: string) {
  const records = docs.records(dealId);
  const sighted = docs.sightedForModel?.(dealId, records.map(({ docId }) => docId));
  return sighted ? records.filter(({ docId }) => sighted.has(docId)) : records;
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
