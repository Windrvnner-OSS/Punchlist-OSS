import { z } from 'zod';
import { DealId, QuestionId } from '../domain/model';
import { fail, ok, rejected } from '../domain/result';
import { changedElsewhere } from './changedElsewhere';
import { responseMergeView, selectResponseMerge } from './drafting';
import { qaLogVersion } from './qaLogVersion';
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

export type WindowMergeOutcome = { kind: 'responseMerge' } & (
  | { outcome: 'reuse'; text: string | undefined; busy: boolean }
  | { outcome: 'started' }
);

function mergeSnapshot(state: State, { dealId, questionId, seen, rev }: MergeSelection) {
  const question = state.questions[questionId];
  if (question?.dealId !== dealId || question.rev !== rev) return;
  if ((qaLogVersion(state.deals[dealId]?.qaLogs[0]?.last) ?? null) !== seen) return;
  const kept = qaKept(state, question);
  if (!Object.keys(kept).length) return;
  return { question, log: kept.response };
}

export function dispatchWindowMerge(store: Store, input: MergeSelection, live: () => boolean) {
  const admit = windowWriteAdmission(store, live);
  const refused = admit();
  if (refused) return refused;
  const state = store.get();
  const snapshot = mergeSnapshot(state, input);
  if (!snapshot) return fail(changedElsewhere('conflict'));
  const { draft, hasDraft, busy } = responseMergeView(input.questionId);
  if (!input.again && (hasDraft || busy)) {
    return ok<WindowMergeOutcome>({ kind: 'responseMerge', outcome: 'reuse', text: draft?.text, busy });
  }
  if (busy) return fail(rejected('Response merging is already in progress'));
  if (snapshot.log === undefined) return fail(changedElsewhere('conflict'));
  const current = (latest: State) => !admit()
    && mergeSnapshot(latest, input)?.log === snapshot.log;
  const choice = selectResponseMerge(store, snapshot.question, snapshot.log, input.again, current);
  return choice
    ? ok<WindowMergeOutcome>({ kind: 'responseMerge', outcome: 'started' })
    : fail(rejected('Response merging is unavailable'));
}
