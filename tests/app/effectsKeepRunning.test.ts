// @vitest-environment node
// #2009: a command effect (a draft, a key-information lookup, a reassessment) is fire-and-forget and outlives its
// request, so it never runs under the stop of the request that dispatched it, even when its caller waits on it.
import { expect, it } from 'vitest';
import { LookUpKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { CreateQuestion } from '../../src/app/commands/questions';
import { currentStopSignal } from '../../src/backend/signInToken';
import { ok, resultValue } from '../../src/domain/result';
import { emptyDeal, make } from './dealKit';
import { inRequest } from './stopStandIn';

it('runs the draft a waiting question-draft request dispatched with no stop scope', async () => {
  const seen: unknown[] = [];
  const draft = async () => {
    seen.push(currentStopSignal());
    return ok({ status: 'found' as const, text: 'See Schedule 2.', sources: [] });
  };
  const made = make({ ai: { draft } });
  const dealId = await emptyDeal(made);
  resultValue(await made.store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const questionId = Object.keys(made.store.get().questions)[0];
  const caller = new AbortController();
  resultValue(await inRequest(caller, () => RequestQuestionDraft.run(made.store, { dealId, questionId })));
  expect(seen).toEqual([undefined]);
});

it('runs the key-information lookup a waiting request dispatched with no stop scope', async () => {
  const seen: unknown[] = [];
  const keyInformation = async () => {
    seen.push(currentStopSignal());
    return ok({ sent: 1, parties: [], details: '' });
  };
  const docs = { list: async () => ok([{ name: 'Agreement.pdf', docId: 'doc_agreement', folder: '' }]) };
  const made = make({ ai: { keyInformation }, docs });
  const dealId = await emptyDeal(made);
  await inRequest(new AbortController(), () => LookUpKeyInformation.run(made.store, { dealId }));
  expect(seen).toEqual([undefined]);
});
