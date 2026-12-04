import { qaLogVersion } from './qaLogVersion';
import { fail, ok, rejected } from '../domain/result';
import { keepResponseVersion, selectResponseMerge } from './drafting';
import { logOf } from './qaLog';
import { qaKept } from './state';
import { inTwoVersions, logVersionQueue, nextLogVersion } from './qaView';
import type { Store } from './store';
import type { WindowQaLogRequest } from './windowQaLog';

type KeepInput = Extract<WindowQaLogRequest, { name: 'KeepQaLogVersion' }>['input'];

export function openResolve(store: Store, dealId: string, questionId?: string) {
  const first = questionId ?? inTwoVersions(store.get(), dealId)[0]?.id;
  if (first) store.ui({ selectedQuestion: first, dialog: { kind: 'resolveQa', dealId, questionId: first } });
}

const keptMessage = {
  app: 'the app’s version kept', log: 'the log’s version taken', merged: 'merged response used',
};

export async function keepReviewedVersion(store: Store, input: KeepInput, live: () => boolean) {
  const { dealId, questionId, pick, merged, fields, seen } = input;
  const state = store.get();
  const { dialog } = state.ui;
  const actor = state.user?.name;
  const question = state.questions[questionId];
  const queue = input.queue?.filter((id) => state.questions[id]?.dealId === dealId)
    ?? logVersionQueue(state, dealId, questionId);
  const current = () => live() && store.get().user?.name === actor;
  const result = await keepResponseVersion(store, dealId, questionId, pick, { merged, fields, seen }, current);
  if (!result.ok) {
    if (current()) store.toast(result.error.message, 'warn');
    return result;
  }
  if (current() && question) {
    store.toast(`Q${question.n}: ${keptMessage[pick]}`, 'done', { label: 'Undo', opId: result.value.opId });
  }
  let nextQuestionId: string | undefined;
  if (current() && dialog?.kind === 'resolveQa' && dialog.dealId === dealId && dialog.questionId === questionId
    && store.get().ui.dialog === dialog) {
    nextQuestionId = nextLogVersion(store.get(), queue, queue.indexOf(questionId));
    if (nextQuestionId) openResolve(store, dealId, nextQuestionId);
    else store.ui({ dialog: null });
  }
  return ok({ kind: 'command' as const, ...result.value, nextQuestionId });
}

export function requestReviewedMerge(
  store: Store, { dealId, questionId, seen, again }: {
    dealId: string; questionId: string; seen: string; again: boolean;
  },
) {
  const state = store.get();
  const question = state.questions[questionId];
  if (!question || question.dealId !== dealId || qaLogVersion(logOf(store, dealId)?.last) !== seen) {
    return fail(rejected('The Q&A log was updated since. Look at the versions again'));
  }
  const fields = qaKept(state, question);
  if (!Object.keys(fields).length) return fail(rejected(`Q${question.n} is no longer in two versions`));
  const choice = selectResponseMerge(store, question, fields.response ?? '', again);
  return ok({ kind: 'resolveMerge' as const, choice });
}
