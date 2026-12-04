import { z } from 'zod';
import { DealId, QuestionId } from '../domain/model';
import { fail, ok, rejected } from '../domain/result';
import { changedElsewhere } from './changedElsewhere';
import { selectResponseMerge } from './drafting';
import { qaKept, type State } from './state';
import type { Store } from './store';
import { windowWriteAdmission } from './windowWriteAdmission';

export const windowMergeRequest = z.strictObject({
  name: z.literal('SelectResponseMerge'),
  input: z.strictObject({
    dealId: DealId, questionId: QuestionId, seen: z.string().nullable(), rev: z.number().int(), again: z.boolean(),
  }),
});

export type MergeSelection = z.output<typeof windowMergeRequest>['input'];

function mergeSnapshot(state: State, { dealId, questionId, seen, rev }: MergeSelection) {
  const question = state.questions[questionId];
  if (question?.dealId !== dealId || question.rev !== rev) return;
  if ((state.deals[dealId]?.qaLogs[0]?.last?.at ?? null) !== seen) return;
  const log = qaKept(state, question).response;
  if (log === undefined) return;
  return { question, log };
}

export function dispatchWindowMerge(store: Store, input: MergeSelection, live: () => boolean) {
  const admit = windowWriteAdmission(store, live);
  const refused = admit();
  if (refused) return refused;
  const state = store.get();
  const snapshot = mergeSnapshot(state, input);
  if (!snapshot) return fail(changedElsewhere('conflict'));
  const current = (latest: State) => !admit()
    && mergeSnapshot(latest, input)?.log === snapshot.log;
  const choice = selectResponseMerge(store, snapshot.question, snapshot.log, input.again, current);
  return choice ? ok({ kind: 'action' as const, data: null }) : fail(rejected('Response merging is unavailable'));
}
