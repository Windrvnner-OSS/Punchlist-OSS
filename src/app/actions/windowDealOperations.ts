import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import type { ActionOutcome } from '../dispatchCatalog';
import { loadAllForSearch } from '../search';
import type { Store } from '../store';
import { indexDealInput } from './indexDeal';
import { resumeIndexing } from '../indexing';
import { dealMissing } from '../action';
import { checkEverythingInput } from './checkEverything';
import { openDeal } from '../unattended';
import { checklistDealInput } from './checklistStanding';

export const windowDealOperation = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('LoadDeal'),
    input: checklistDealInput.extend({ view: z.enum(['full', 'checklist', 'route']) }),
  }),
  z.strictObject({ name: z.literal('RetryDeal'), input: checklistDealInput }),
  z.strictObject({ name: z.literal('RefreshChecklist'), input: checklistDealInput }),
  z.strictObject({ name: z.literal('CheckEverything'), input: checkEverythingInput.strict() }),
  z.strictObject({ name: z.literal('IndexDeal'), input: indexDealInput.strict() }),
  z.strictObject({ name: z.literal('PollDealCheck'), input: checklistDealInput }),
  z.strictObject({ name: z.literal('LoadDealsForSearch'), input: z.strictObject({}) }),
]);

export type WindowDealOperation = z.input<typeof windowDealOperation>;

export async function dispatchWindowDealOperation(
  store: Store, request: WindowDealOperation, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  if (!live()) return fail(notFound('Catalog session is no longer available'));
  if ('dealId' in request.input) {
    const missing = dealMissing(store, request.input.dealId);
    if (missing) return missing;
  }
  switch (request.name) {
    case 'LoadDeal':
      if (request.input.view === 'checklist') await store.loadDealWithChecklist(request.input.dealId);
      else if (request.input.view === 'route') await openDeal(store, request.input.dealId);
      else await store.loadDeal(request.input.dealId);
      break;
    case 'RetryDeal':
      await store.retryDeal(request.input.dealId);
      break;
    case 'RefreshChecklist':
      await store.refreshChecklist(request.input.dealId);
      break;
    case 'CheckEverything': {
      const { dealId, deep, onlyLeft } = request.input;
      await store.checkEverything(dealId, deep, onlyLeft);
      break;
    }
    case 'IndexDeal': {
      const result = await resumeIndexing(store, request.input.dealId, live);
      if (result && !result.ok) return result;
      break;
    }
    case 'PollDealCheck':
      await store.refreshChecked(request.input.dealId);
      break;
    case 'LoadDealsForSearch':
      await loadAllForSearch(store);
      break;
  }
  return ok({ kind: 'action', data: null });
}
