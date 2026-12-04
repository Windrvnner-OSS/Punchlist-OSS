import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { dealMissing } from '../action';
import { loadPage } from '../conversations';
import type { ActionOutcome } from '../dispatchCatalog';
import type { Store } from '../store';
import { citedPageInput } from './readCitedPage';

const documentInput = citedPageInput.pick({ dealId: true, docId: true }).strict();
const pageInput = citedPageInput.extend({ loc: z.string() }).strict();
export const windowDealRead = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('LoadAudit'), input: z.strictObject({ recordId: z.string().min(1) }) }),
  z.strictObject({
    name: z.literal('LoadLastQuestionEditor'),
    input: z.strictObject({ questionId: z.string().min(1), rev: z.number().int().nonnegative() }),
  }),
  z.strictObject({ name: z.literal('LoadDocumentDrafts'), input: documentInput }),
  z.strictObject({ name: z.literal('LoadDocumentPlaces'), input: documentInput }),
  z.strictObject({ name: z.literal('OpenCitedPage'), input: pageInput }),
  z.strictObject({ name: z.literal('RetryCitedPage'), input: pageInput }),
]);

export type WindowDealRead = z.input<typeof windowDealRead>;

export async function dispatchWindowDealRead(
  store: Store, request: WindowDealRead, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  if (!live()) return fail(notFound('Catalog session is no longer available'));
  switch (request.name) {
    case 'LoadAudit':
      return loadAudit(store, request.input.recordId);
    case 'LoadLastQuestionEditor':
      return loadLastQuestionEditor(store, request.input);
    default:
      return readDocument(store, request);
  }
}

async function loadAudit(store: Store, recordId: string): Promise<Result<ActionOutcome>> {
  return readOutcome(await store.loadAudit(recordId));
}

async function loadLastQuestionEditor(
  store: Store, { questionId, rev }: { questionId: string; rev: number },
): Promise<Result<ActionOutcome>> {
  const read = await store.loadAudit(questionId, rev);
  if (!read.ok) return read;
  if (store.get().questions[questionId]?.rev !== rev) {
    return fail({ kind: 'conflict', message: 'The question changed while its history was read.' });
  }
  return ok({ kind: 'questionEditor', actor: read.value.at(-1)?.actor ?? '' });
}

async function readDocument(
  store: Store, request: Exclude<WindowDealRead, { name: 'LoadAudit' | 'LoadLastQuestionEditor' }>,
): Promise<Result<ActionOutcome>> {
  const { dealId, docId } = request.input;
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  switch (request.name) {
    case 'LoadDocumentDrafts':
      return readOutcome(await store.loadDrafts(dealId, docId));
    case 'LoadDocumentPlaces':
      return readOutcome(await store.loadPlaces(dealId, docId));
    default:
      await loadPage(store, dealId, request.input, request.name === 'RetryCitedPage');
      return ok({ kind: 'action', data: null });
  }
}

function readOutcome(result: Result<unknown>): Result<ActionOutcome> {
  return result.ok ? ok({ kind: 'action', data: null }) : result;
}
