import { z } from 'zod';
import { DealId, QuestionId } from '../domain/model';
import { fail, notFound, ok } from '../domain/result';
import { commandBusy } from './actionKeys';
import { clearSettledPicks } from './closeSettledPicks';
import { commandParseFailure } from './command';
import { CloseSettledQuestions, isCloseRefusal } from './commands/closeSettled';
import type { CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';

const closeRequest = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('ReviewCloseSettled'), input: z.strictObject({ dealId: DealId }) }),
  z.strictObject({
    name: z.literal('SubmitCloseSettled'),
    input: z.strictObject({
      receipt: z.uuid(),
      questionIds: z.array(QuestionId).min(1).refine((ids) => new Set(ids).size === ids.length),
    }),
  }),
  z.strictObject({
    name: z.literal('CloseThisQuestion'), input: z.strictObject({ dealId: DealId, questionId: QuestionId }),
  }),
]);

export type WindowCloseSettledRequest = z.infer<typeof closeRequest>;
export type CloseSettledReview = { kind: 'closeSettledReview'; receipt: string };

const unavailable = () => fail(notFound('The Close Settled review is no longer available'));

function runClose(
  store: Store, dealId: string, questionIds: string[], key: string, current: () => boolean,
) {
  return store.dispatch(CloseSettledQuestions, { dealId, questionIds }, {
    idempotencyKey: 'close-settled-' + key,
    quietRefusal: isCloseRefusal,
    admit: () => current() ? undefined : unavailable(),
  });
}

type Review = { receipt: string; dealId: string; current: () => boolean; submitting: boolean };

function beginReview(store: Store, dealId: string, live: () => boolean): Review | undefined {
  const { user, ui: { dialog } } = store.get();
  if (dialog?.kind !== 'closeSettled' || dialog.dealId !== dealId || !live()) return;
  const current = () => live() && store.get().user?.name === user?.name && store.get().ui.dialog === dialog;
  return { dealId, receipt: crypto.randomUUID(), current, submitting: false };
}

async function closeOne(store: Store, dealId: string, questionId: string, live: () => boolean) {
  const actor = store.get().user?.name;
  const result = await runClose(store, dealId, [questionId], questionId,
    () => live() && store.get().user?.name === actor);
  return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
}

// #1739: The checklist review belongs to its window, deal, and signed-in user.
export function windowCloseSettled(store: Store, live: () => boolean) {
  let review: Review | undefined;

  async function open(dealId: string) {
    if (!store.get().deals[dealId]) return unavailable();
    const opened = beginReview(store, dealId, live);
    if (!opened) return unavailable();
    if (review?.current() && review.submitting) return commandBusy();
    review = opened;
    await store.refreshChecklist(dealId);
    if (review !== opened || !opened.current()) return unavailable();
    return ok<CloseSettledReview>({ kind: 'closeSettledReview', receipt: opened.receipt });
  }

  async function submit(receipt: string, questionIds: string[]) {
    const active = review;
    if (!active || active.receipt !== receipt || !active.current()) return unavailable();
    if (active.submitting) return commandBusy();
    const current = () => review === active && active.current();
    active.submitting = true;
    try {
      const result = await runClose(store, active.dealId, questionIds, active.dealId, current);
      if (!result.ok) return result;
      if (current()) {
        clearSettledPicks(store, active.dealId);
        store.ui({ dialog: null });
      }
      if (review === active) review = undefined;
      return ok({ kind: 'command' as const, ...result.value });
    } finally {
      active.submitting = false;
    }
  }

  function dispatch(request: WindowCloseSettledRequest) {
    switch (request.name) {
      case 'ReviewCloseSettled': return open(request.input.dealId);
      case 'SubmitCloseSettled': return submit(request.input.receipt, request.input.questionIds);
      case 'CloseThisQuestion': return closeOne(store, request.input.dealId, request.input.questionId, live);
    }
  }

  return (request: CatalogRequest) => {
    if (!closeRequest.options.some((schema) => schema.shape.name.value === request.name)) return;
    const parsed = closeRequest.safeParse(request);
    return parsed.success ? dispatch(parsed.data) : Promise.resolve(commandParseFailure(parsed.error));
  };
}
