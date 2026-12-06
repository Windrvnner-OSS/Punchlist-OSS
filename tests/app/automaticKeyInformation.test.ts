// Automatic lookup is local to the indexing runner, not to observers of a synced deal.
import { expect, it, vi } from 'vitest';
import { DealStatus } from '../../src/app/actions/readStatus';
import { LookUpKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { AddFolders, CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { followDeals, pickUpIndexing, watchIndexing } from '../../src/app/indexing';
import { freshenOutcome } from '../../src/app/folderWatch';
import { fail, ok } from '../../src/domain/result';
import type { KeyInformationResult } from '../../src/ports';
import { make } from './dealKit';
import { gate } from '../fixtures/gate';

const folder = { path: 'C:/Deals/Proseware', label: 'Data room', files: 120, size: '1 MB' };
const indexed = { ...folder, indexed: 120, reviewed: 0 };
const progress = { folders: [indexed], log: [], done: true };
const party = { role: 'Target', name: 'Proseware', sources: [
  { docId: 'doc_0', doc: 'Sale agreement.pdf', loc: 'p. 1' },
] };

function services() {
  const keyInformation = vi.fn(async () => ok({ sent: 1, parties: [party], details: '' }));
  const list = async () => ok(Array.from({ length: 120 }, (_, index) => ({
    docId: `doc_${index}`, name: `Room document ${index}.pdf`, folder: '', pages: 1,
  })));
  const docs = { list, poll: async () => ok(progress), freshen: async () => ok('running' as const) };
  return { ai: { keyInformation }, docs, keyInformation };
}

async function deal(made: ReturnType<typeof make>) {
  await made.store.boot();
  const created = await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [folder] });
  if (!created.ok || !created.value.created?.id) throw new Error('Could not create deal');
  return created.value.created.id;
}

async function lookUpTarget(made: ReturnType<typeof make>, dealId: string) {
  await vi.waitFor(() => expect(made.store.get().deals[dealId].target).toBe('Proseware'));
}

it('looks up key information when local indexing finishes without a checklist', async () => {
  const made = make(services());
  const dealId = await deal(made);
  await watchIndexing(made.store, dealId);
  expect(made.store.get().deals[dealId].stage).toBe('ready');
  await lookUpTarget(made, dealId);
});

it('does not let a failed manual lookup prevent the automatic lookup', async () => {
  const hooks = services();
  const keyInformation = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Lookup unavailable' }))
    .mockImplementation(hooks.keyInformation);
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  expect(await LookUpKeyInformation.run(made.store, { dealId })).toMatchObject({ ok: false });
  expect(made.store.get().deals[dealId].keyInfoError).toBe('Lookup unavailable');
  await watchIndexing(made.store, dealId);
  await lookUpTarget(made, dealId);
  expect(made.store.get().deals[dealId].keyInfoError).toBe('');
});

it('starts the automatic lookup when a manual lookup is still running at the end of indexing', async () => {
  const hooks = services();
  const release = gate<void>();
  const keyInformation = vi.fn().mockImplementationOnce(async () => {
    await release.promise;
    return fail({ kind: 'failed', message: 'Lookup unavailable' });
  }).mockImplementation(hooks.keyInformation);
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  const manual = LookUpKeyInformation.run(made.store, { dealId });
  try {
    await vi.waitFor(() => expect(keyInformation).toHaveBeenCalledOnce());
    await watchIndexing(made.store, dealId);
    expect(made.store.get().deals[dealId].stage).toBe('ready');
  } finally {
    release.resolve();
  }
  expect(await manual).toMatchObject({ ok: false });
  await lookUpTarget(made, dealId);
});

it('returns a fresh manual result while automatic lookup is queued', async () => {
  const hooks = services();
  const entered = gate<void>();
  const release = gate<void>();
  const firstReply = { sent: 1, parties: [party], details: '' };
  const secondReply: KeyInformationResult = { sent: 1, parties: [], details: 'The purchase price is $2 million.' };
  const keyInformation = vi.fn(async () => ok(secondReply)).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return ok(firstReply);
  });
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  const first = LookUpKeyInformation.run(made.store, { dealId });
  let second: typeof first;
  try {
    await entered.promise;
    await watchIndexing(made.store, dealId);
    second = LookUpKeyInformation.run(made.store, { dealId });
  } finally {
    release.resolve();
  }
  expect(await first).toMatchObject({ ok: true, value: firstReply });
  expect(await second).toMatchObject({ ok: true, value: secondReply });
});

it('does not look up key information again when another folder finishes indexing', async () => {
  const hooks = services();
  const made = make(hooks);
  const { store } = made;
  const dealId = await deal(made);
  await watchIndexing(store, dealId);
  await lookUpTarget(made, dealId);
  const newFolder = { ...folder, path: 'C:/Deals/Legal', label: 'Legal' };
  expect(await store.dispatch(AddFolders, { dealId, folders: [newFolder] })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].stage).toBe('indexing');
  store.services.docs.poll = async () => ok({ ...progress, folders: [indexed, { ...indexed, ...newFolder }] });
  await watchIndexing(store, dealId);
  await store.quiesce();
  expect(store.get().deals[dealId].stage).toBe('ready');
  expect(hooks.keyInformation).toHaveBeenCalledTimes(1);
});

it.for([false, true])('picks up missed lookup on reopening (earlier manual error: %s)', async (failed, test) => {
  const hooks = services();
  const keyInformation = vi.fn().mockImplementation(hooks.keyInformation);
  if (failed) keyInformation.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Manual lookup failed' }));
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  if (failed) expect(await LookUpKeyInformation.run(made.store, { dealId })).toMatchObject({ ok: false });
  await made.store.dispatch(RecordIndexingProgress, { ...progress, dealId }, { quiet: true });
  const reopened = make({ ...hooks, repo: made.repo });
  test.onTestFinished(pickUpIndexing(reopened.store));
  await reopened.store.boot();
  await lookUpTarget(reopened, dealId);
  expect(reopened.store.get().deals[dealId].keyInfoError).toBe('');
});

it('leaves the marker unset when the indexed room is empty', async ({ onTestFinished }) => {
  const hooks = services();
  const empty = { ...indexed, files: 0, indexed: 0 };
  const keyInformation = vi.fn(async () => ok({ sent: 0, parties: [], details: '' }));
  const list = vi.fn(async () => ok([]));
  const made = make({
    ai: { keyInformation },
    docs: { ...hooks.docs, list, poll: async () => ok({ ...progress, folders: [empty] }) },
  });
  const dealId = await deal(made);
  await watchIndexing(made.store, dealId);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  await made.store.quiesce();
  expect(keyInformation).not.toHaveBeenCalled();
  expect(made.store.get().deals[dealId].keyInfoAt).toBe('');

  const reopened = make({ ...hooks, docs: { ...hooks.docs, list: async () => ok([]) }, repo: made.repo });
  onTestFinished(pickUpIndexing(reopened.store));
  await reopened.store.boot();
  await reopened.store.quiesce();
  expect(hooks.keyInformation).not.toHaveBeenCalled();
});

it('looks up key information when a previously empty room finishes a new indexing run', async ({ onTestFinished }) => {
  const hooks = services();
  const made = make(hooks);
  const dealId = await deal(made);
  onTestFinished(followDeals(made.store));
  const empty = { ...indexed, files: 0, indexed: 0 };
  await made.store.dispatch(RecordIndexingProgress, { ...progress, dealId, folders: [empty] }, { quiet: true });
  expect(hooks.keyInformation).not.toHaveBeenCalled();
  expect(await freshenOutcome(made.store, dealId)).toBe('finished');
  await lookUpTarget(made, dealId);
});

it('finishes indexing before the lookup returns and reports its failure without setting the marker', async () => {
  const hooks = services();
  let finish: () => void = () => {};
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  const keyInformation = vi.fn(async () => {
    await waiting;
    return fail({ kind: 'failed', message: 'The service is unavailable' });
  });
  const made = make({ ...hooks, ai: { keyInformation } });
  const { store } = made;
  const dealId = await deal(made);
  try {
    await watchIndexing(store, dealId);
    expect(store.get().deals[dealId].stage).toBe('ready');
    await vi.waitFor(() => expect(keyInformation).toHaveBeenCalledOnce());
  } finally {
    finish();
  }
  await vi.waitFor(async () => {
    expect(await DealStatus.run(store, { deal: dealId })).toMatchObject({
      ok: true, value: { keyInformationError: 'Key information not looked up: The service is unavailable' },
    });
  });
  expect(store.get().deals[dealId].keyInfoAt).toBe('');
});
