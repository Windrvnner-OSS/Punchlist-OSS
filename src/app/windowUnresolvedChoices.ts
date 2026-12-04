import { z } from 'zod';
import { Question } from '../domain/model';
import { fail, notFound, ok, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { prepareUnresolved, retryUnresolved, submitUnresolved, type UnresolvedPreview } from './addUnresolved';
import {
  clearAppliedUnresolvedChoices, keepUnresolvedChoices, unresolvedChoices, unresolvedChoicesInput,
} from './addUnresolvedChoices';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';

const id = z.string().min(1);
const dealInput = z.strictObject({ dealId: id });
const pointFields = { key: id, what: z.string(), need: z.string(), workstream: z.string() };
const gap = z.strictObject({ ...pointFields, kind: z.literal('gap'), itemId: id });
const finding = z.strictObject({ ...pointFields, kind: z.literal('finding'), findingId: id });
const point = z.discriminatedUnion('kind', [gap, finding]);
const drafted = z.discriminatedUnion('kind', [gap.extend({ text: z.string() }), finding.extend({ text: z.string() })]);

// The local window supplies its existing preview progress and cancellation controls.
const progress = z.strictObject({
  count: z.custom<(count: number) => void>((value) => typeof value === 'function'),
  signal: z.instanceof(AbortSignal),
});
const prepareInput = dealInput.extend({ progress: progress.optional() });
const retryInput = dealInput.extend({ out: z.array(point) });
const keepInput = unresolvedChoicesInput.extend(dealInput.shape);
const submitInput = dealInput.extend({
  points: z.array(drafted),
  links: z.array(z.strictObject({ point, q: Question })),
});

const unresolvedRequest = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('PrepareUnresolved'), input: prepareInput }),
  z.strictObject({ name: z.literal('RetryUnresolved'), input: retryInput }),
  z.strictObject({ name: z.literal('KeepUnresolvedChoices'), input: keepInput }),
  z.strictObject({ name: z.literal('SubmitUnresolvedReview'), input: submitInput }),
]);

export type WindowUnresolvedRequest = z.input<typeof unresolvedRequest>;

type RetryUpdate = Extract<Awaited<ReturnType<typeof retryUnresolved>>, { ok: true }>['value'];
export type WindowUnresolvedOutcome =
  | { kind: 'unresolvedPrepared'; preview: UnresolvedPreview }
  | { kind: 'unresolvedRetried'; update: RetryUpdate }
  | { kind: 'unresolvedApplied'; result: Awaited<ReturnType<typeof submitUnresolved>> };

export function dispatchWindowUnresolved(store: Store, request: CatalogRequest) {
  const { name, input } = request;
  if (name !== 'PrepareUnresolved' && name !== 'RetryUnresolved' &&
      name !== 'KeepUnresolvedChoices' && name !== 'SubmitUnresolvedReview') return undefined;
  const parsed = unresolvedRequest.safeParse({ name, input });
  if (!parsed.success) return actionParseFailure(parsed.error);
  const dealId = parsed.data.input.dealId;
  if (!store.get().deals[dealId]) return fail(notFound('Deal not found', dealId));
  return runUnresolvedReview(store, parsed.data);
}

async function runUnresolvedReview(
  store: Store, request: z.output<typeof unresolvedRequest>,
): Promise<Result<ActionOutcome>> {
  const dealId = request.input.dealId;
  switch (request.name) {
    case 'KeepUnresolvedChoices': {
      const { off, linked } = request.input;
      keepUnresolvedChoices(dealId, { off: new Set(off), linked: new Map(linked) });
      return ok({ kind: 'action', data: null });
    }
    case 'PrepareUnresolved': {
      const { linked } = unresolvedChoices(dealId);
      const result = await prepareUnresolved(store, dealId, request.input.progress, linked);
      if (!result) return ok({ kind: 'canceled' });
      return result.ok ? ok({ kind: 'unresolvedPrepared', preview: result.value }) : result;
    }
    case 'RetryUnresolved': {
      const result = await retryUnresolved(store, dealId, request.input.out);
      return result.ok ? ok({ kind: 'unresolvedRetried', update: result.value }) : result;
    }
    case 'SubmitUnresolvedReview': {
      const clearChoices = clearAppliedUnresolvedChoices(dealId);
      const result = await submitUnresolved(store, dealId, request.input);
      if (result.kind === 'added') clearChoices();
      return ok({ kind: 'unresolvedApplied', result });
    }
  }
}
