import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { dealMissing } from '../action';
import { loadPage } from '../conversations';
import type { ActionOutcome } from '../dispatchCatalog';
import type { Store } from '../store';
import { citedPageInput } from './readCitedPage';

const pageInput = citedPageInput.extend({ loc: z.string() }).strict();
export const windowDealRead = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('OpenCitedPage'), input: pageInput }),
  z.strictObject({ name: z.literal('RetryCitedPage'), input: pageInput }),
]);

export type WindowDealRead = z.input<typeof windowDealRead>;

export async function dispatchWindowDealRead(
  store: Store, request: WindowDealRead, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  if (!live()) return fail(notFound('Catalog session is no longer available'));
  const missing = dealMissing(store, request.input.dealId);
  if (missing) return missing;
  await loadPage(store, request.input.dealId, request.input, request.name === 'RetryCitedPage');
  return ok({ kind: 'action', data: null });
}
