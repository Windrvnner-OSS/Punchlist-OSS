import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: a command effect outlives its request but not the host. When the host stops, an effect's model call ends and
// the Store's drain completes: a draft ends as ended with the stop's reason (drafted again later), a key-information
// lookup and a reassessment write nothing and log nothing (the lookup stays due, the finding stays as it was). A
// provider failure that lands as the stop fires is still a provider failure: it is written and logged.
import { expect, it, vi } from 'vitest';
import { MemoryFailures } from '../adapters/failures';
import { RequestDraft } from '../../src/app/commands/drafts';
import { Reassess } from '../../src/app/commands/findings';
import { RequestKeyInformation } from '../../src/app/commands/keyInformation';
import { CreateQuestion } from '../../src/app/commands/questions';
import { DRAFT_ENDED } from '../../src/app/draftEnded';
import { dealFindings } from '../../src/app/state';
import { resultValue } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';
import { failingAtStop, hungModel } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const PROVIDER_FAILURE = 'The model service said 500: internal error';

async function stoppingHost(call: 'draft' | 'keyInformation' | 'reassess', provider?: 'fails' | 'busy') {
  const host = new AbortController();
  const hung = provider ? failingAtStop(PROVIDER_FAILURE, provider === 'busy' ? 'unreachable' : 'failed') : hungModel();
  const made = make({ ai: { [call]: hung.call }, stopping: host.signal });
  const failures = new MemoryFailures();
  made.store.services.failures = failures;
  const dealId = await largeDeal(made);
  const stop = async () => {
    await expect.poll(() => hung.calls).toBe(1);
    host.abort(new Error('The host is stopping'));
    await made.store.quiesce();
  };
  return { ...made, dealId, hung, stop, failures };
}

async function heldDraft(made: Awaited<ReturnType<typeof stoppingHost>>) {
  const { store, dealId } = made;
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which conditions remain?' }));
  const question = Object.values(store.get().questions).find((q) => q.text === 'Which conditions remain?')!;
  resultValue(await store.dispatch(RequestDraft, { dealId, questionId: question.id }));
  await made.stop();
  return store.get().questions[question.id].draft;
}

it('ends a draft in flight as ended, with the stop\'s reason and no log line, when the host stops', async () => {
  const made = await stoppingHost('draft');
  const draft = await heldDraft(made);
  expect(draft).toMatchObject({ status: 'failed', error: `${DRAFT_ENDED}: The host is stopping` });
  expect(made.failures.read()).toEqual([]);
});

it('keeps and logs a provider failure of a draft that lands as the host stops', async () => {
  const made = await stoppingHost('draft', 'fails');
  const draft = await heldDraft(made);
  expect(draft).toMatchObject({ status: 'failed', error: PROVIDER_FAILURE });
  expect(made.failures.read()).toMatchObject([{ what: 'draft', cause: PROVIDER_FAILURE }]);
});

it('keeps and logs a draft whose service is still busy as the host stops', async () => {
  const made = await stoppingHost('draft', 'busy');
  const draft = await heldDraft(made);
  expect(draft).toMatchObject({ status: 'failed' });
  expect(draft?.status === 'failed' && !!draft.error?.startsWith(DRAFT_ENDED)).toBe(false);
  expect(made.failures.read()).toMatchObject([{ what: 'draft', cause: expect.stringContaining(PROVIDER_FAILURE) }]);
});

it('keeps and logs a provider failure of a key-information lookup that lands as the host stops', async () => {
  const { store, dealId, stop, failures } = await stoppingHost('keyInformation', 'fails');
  resultValue(await store.dispatch(RequestKeyInformation, { dealId, automatic: false }));
  await stop();
  expect(store.get().deals[dealId].keyInfoError).toContain(PROVIDER_FAILURE);
  expect(failures.read()).toMatchObject([{ what: 'key information', cause: PROVIDER_FAILURE }]);
});

it('reports the reassessment failure of a provider failure that lands as the host stops', async () => {
  const { store, dealId, stop } = await stoppingHost('reassess', 'fails');
  const finding = dealFindings(store.get(), dealId)[0];
  const followUps: unknown[] = [];
  const onEffect = (input: unknown) => followUps.push(input);
  resultValue(await store.dispatch(Reassess, { dealId, findingId: finding.id }, { onEffect }));
  await stop();
  expect(followUps).toMatchObject([{ findingId: finding.id, result: { error: expect.any(String) } }]);
});

it('writes nothing for a key-information lookup in flight when the host stops', async () => {
  const { store, dealId, stop, failures } = await stoppingHost('keyInformation');
  const before = store.get().deals[dealId];
  resultValue(await store.dispatch(RequestKeyInformation, { dealId, automatic: false }));
  await stop();
  const after = store.get().deals[dealId];
  expect(after.keyInfoError ?? '').toBe(before.keyInfoError ?? '');
  expect(after.keyInfoAt).toBe(before.keyInfoAt);
  expect(failures.read()).toEqual([]);
});

it('leaves a finding as it was when the host stops its reassessment', async () => {
  const { store, dealId, stop } = await stoppingHost('reassess');
  const finding = dealFindings(store.get(), dealId)[0];
  const followUps: unknown[] = [];
  const onEffect = (input: unknown) => followUps.push(input);
  resultValue(await store.dispatch(Reassess, { dealId, findingId: finding.id }, { onEffect }));
  await stop();
  expect(store.get().findings[finding.id]).toEqual(finding);
  expect(followUps).toEqual([]);
});
