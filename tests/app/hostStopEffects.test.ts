// @vitest-environment node
// #2009: a command effect outlives its request but not the host. When the host stops, an effect's model call ends and
// the Store's drain completes: a draft ends as ended (drafted again later), a key-information lookup and a
// reassessment write nothing and log nothing (the lookup stays due, the finding stays as it was).
import { expect, it } from 'vitest';
import { RequestDraft } from '../../src/app/commands/drafts';
import { Reassess } from '../../src/app/commands/findings';
import { RequestKeyInformation } from '../../src/app/commands/keyInformation';
import { CreateQuestion } from '../../src/app/commands/questions';
import { DRAFT_ENDED } from '../../src/app/draftEnded';
import { dealFindings } from '../../src/app/state';
import { resultValue } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';
import { hungModel } from './stopStandIn';

async function stoppingHost(call: 'draft' | 'keyInformation' | 'reassess') {
  const host = new AbortController();
  const hung = hungModel();
  const made = make({ ai: { [call]: hung.call }, stopping: host.signal });
  const dealId = await largeDeal(made);
  const stop = async () => {
    await expect.poll(() => hung.calls).toBe(1);
    host.abort(new Error('The host is stopping'));
    await made.store.quiesce();
  };
  return { ...made, dealId, hung, stop };
}

it('ends a draft in flight as ended when the host stops', async () => {
  const { store, dealId, stop } = await stoppingHost('draft');
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const question = Object.values(store.get().questions).find((q) => q.text === 'Which conditions remain?')!;
  resultValue(await store.dispatch(RequestDraft, { dealId, questionId: question.id }));
  await stop();
  expect(store.get().questions[question.id].draft).toMatchObject({ status: 'failed', error: DRAFT_ENDED });
});

it('writes nothing for a key-information lookup in flight when the host stops', async () => {
  const { store, dealId, stop } = await stoppingHost('keyInformation');
  const before = store.get().deals[dealId];
  resultValue(await store.dispatch(RequestKeyInformation, { dealId, automatic: false }));
  await stop();
  const after = store.get().deals[dealId];
  expect(after.keyInfoError ?? '').toBe(before.keyInfoError ?? '');
  expect(after.keyInfoAt).toBe(before.keyInfoAt);
});

it('leaves a finding as it was when the host stops its reassessment', async () => {
  const { store, dealId, stop } = await stoppingHost('reassess');
  const finding = dealFindings(store.get(), dealId)[0];
  resultValue(await store.dispatch(Reassess, { dealId, findingId: finding.id }));
  await stop();
  expect(store.get().findings[finding.id]).toEqual(finding);
});
