import { z } from 'zod';
import { fail, notFound, ok, rejected, signedOut, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { stopDraftAll } from './actions/draftAll';
import { draftAll } from './drafting';
import { keepUnresolvedChoices, unresolvedChoicesInput } from './addUnresolvedChoices';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';

const dealInput = z.strictObject({ dealId: z.string().min(1) });
const choicesInput = unresolvedChoicesInput.extend(dealInput.shape);

export type WindowDiligenceRequest =
  | { name: 'ConfirmDraftAll' | 'StopDraftAll'; input: z.input<typeof dealInput> }
  | { name: 'KeepUnresolvedChoices'; input: z.input<typeof choicesInput> };

const done = (data: unknown): Result<ActionOutcome> => ok({ kind: 'action', data });

export function dispatchWindowDiligence(store: Store, request: CatalogRequest, live: () => boolean) {
  if (request.name === 'KeepUnresolvedChoices') {
    const input = choicesInput.safeParse(request.input);
    if (!input.success) return actionParseFailure(input.error);
    const { dealId, off, linked } = input.data;
    if (!store.get().deals[dealId]) return fail(notFound('Deal not found', dealId));
    keepUnresolvedChoices(dealId, { off: new Set(off), linked: new Map(linked) });
    return done(null);
  }
  if (request.name !== 'ConfirmDraftAll' && request.name !== 'StopDraftAll') return undefined;
  const input = dealInput.safeParse(request.input);
  if (!input.success) return actionParseFailure(input.error);
  const { dealId } = input.data;
  if (request.name === 'StopDraftAll') {
    // #1739: The stop worker claims synchronously, including while the batch is paused for sign-in.
    return stopDraftAll(store, dealId) ? done(null) : fail(notFound('No running draft batch', dealId));
  }
  return confirmDraftAll(store, dealId, live);
}

async function confirmDraftAll(store: Store, dealId: string, live: () => boolean): Promise<Result<ActionOutcome>> {
  const showingDeal = () => {
    const { route } = store.get().ui;
    return route.name === 'qa' && route.dealId === dealId;
  };
  if (!showingDeal() || !store.get().ui.confirmDraftAll) return fail(rejected('Confirm Draft All first'));
  store.ui({ confirmDraftAll: false });
  const actor = store.get().user?.name;
  // The field keeper is initialized by the window before loading its screens.
  const { typedResponse } = await import('./fieldDrafts');
  const ownsBatch = () => live() && !!actor && store.get().user?.name === actor;
  if (!ownsBatch() || !showingDeal() || !store.get().deals[dealId]) {
    return fail(notFound('Draft All is no longer available', dealId));
  }
  const reason = store.readOnly();
  if (reason) return fail(signedOut(reason));
  const entries = await draftAll(store, dealId, (question) => !ownsBatch() || typedResponse(question));
  return entries ? done(entries) : fail(rejected('Draft All could not start'));
}
