// @vitest-environment node
// #2009: work a stoppable request starts that must outlive it (an index run, a folder look, an automatic lookup, a
// check round it triggered) runs under the host's stop only, so a caller stop leaves it running and the host's ends it.
import { expect, it, vi } from 'vitest';
import { CheckPolling } from '../../src/app/checkPolling';
import { CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { freshenOutcome } from '../../src/app/folderWatch';
import { indexCommittedFolders, watchIndexing } from '../../src/app/indexing';
import { startAutomaticKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { currentStopSignal, tokenHolder, withStopSignal } from '../../src/backend/signInToken';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

const folder = { path: 'C:/Deals/Proseware', label: 'Data room', files: 120, size: '1 MB' };
const progress = { folders: [{ ...folder, indexed: 120, reviewed: 0 }], log: [], done: true };
const docList = Array.from({ length: 120 }, (_, index) => ({
  docId: `doc_${index}`, name: `Room document ${index}.pdf`, folder: '', pages: 1,
}));

/** Runs `start` as a stoppable request whose caller has already gone, and hands back what the work saw. */
function underStoppedCaller(start: () => unknown) {
  const caller = new AbortController();
  caller.abort(new Error('The connection closed'));
  withStopSignal(caller.signal, start);
}

/** The host's stop, which the detached work runs under, and which has not fired. */
const host = new AbortController();

async function readyDeal(overrides: Parameters<typeof make>[0]) {
  const docs = { list: async () => ok(docList), poll: async () => ok(progress) };
  const made = make({ docs, stopping: host.signal, ...overrides });
  await made.store.boot();
  const created = await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [folder] });
  if (!created.ok || !created.value.created?.id) throw new Error('Could not create deal');
  return { ...made, dealId: created.value.created.id };
}

/** A deal whose indexing has finished, with no automatic lookup started for it. */
async function indexedDeal(overrides: Parameters<typeof make>[0]) {
  const made = await readyDeal(overrides);
  await made.store.dispatch(RecordIndexingProgress, { dealId: made.dealId, ...progress });
  expect(made.store.get().deals[made.dealId].stage).toBe('ready');
  return made;
}

it('leaves an index watcher a caller started running after the caller stops', async () => {
  const seen: unknown[] = [];
  const poll = async () => {
    seen.push(currentStopSignal());
    return ok(progress);
  };
  const { store, dealId } = await readyDeal({ docs: { poll } });
  underStoppedCaller(() => watchIndexing(store, dealId));
  await vi.waitFor(() => expect(store.get().deals[dealId].stage).toBe('ready'));
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((signal) => signal === host.signal)).toBe(true);
});

it('starts indexing a caller committed under the host\'s stop only', async () => {
  const seen: unknown[] = [];
  const index = async () => {
    seen.push(currentStopSignal());
    return ok(undefined);
  };
  const { store, dealId } = await readyDeal({ docs: { index } });
  underStoppedCaller(() => indexCommittedFolders(store, dealId, [folder.path]));
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
  expect(seen).toEqual([host.signal]);
});

it('runs the automatic key-information lookup under the host\'s stop only', async () => {
  const seen: unknown[] = [];
  const keyInformation = async () => {
    seen.push(currentStopSignal());
    return ok({ sent: 1, parties: [], details: '' });
  };
  const { store, dealId } = await indexedDeal({ ai: { keyInformation } });
  underStoppedCaller(() => startAutomaticKeyInformation(store, dealId));
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
  expect(seen).toEqual([host.signal]);
});

it('runs a folder look a caller started under the host\'s stop only', async () => {
  const seen: unknown[] = [];
  const freshen = async () => {
    seen.push(currentStopSignal());
    return ok('same' as const);
  };
  const { store, dealId } = await indexedDeal({ docs: { freshen } });
  underStoppedCaller(() => void freshenOutcome(store, dealId));
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
  expect(seen.every((signal) => signal === host.signal)).toBe(true);
});

it('starts the check round that a finished check triggers under the host\'s stop only', async () => {
  const seen: unknown[] = [];
  const { store, dealId } = await indexedDeal({});
  vi.spyOn(store, 'checkEverything').mockImplementation(async () => {
    seen.push(currentStopSignal());
    return ok(undefined) as never;
  });
  const polling = new CheckPolling();
  underStoppedCaller(() => polling.restart(store, dealId, 'deep', undefined));
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
  expect(seen).toEqual([host.signal]);
});

/**
 * #1739, #2009: background work never waits for sign-in. A token refused inside work that a signed-in request started
 * fails it as the service not reached, as for any background call, and leaves no sign-in wait behind.
 */
function refusedInBackground() {
  const holder = tokenHolder({ waitMs: 0, token: 'k' });
  const outcomes: string[] = [];
  const read = async () => {
    holder.refused('k');
    try {
      await holder.get();
      outcomes.push('signed in');
    } catch (error) {
      outcomes.push((error as { code?: string }).code ?? 'other');
    }
  };
  const startIn = (start: () => unknown) => holder.withRequest(new AbortController().signal, async () => { start(); });
  return { holder, outcomes, read, startIn };
}

it('fails a check round whose token is refused as unreachable, without waiting for sign-in', async () => {
  const { store, dealId } = await indexedDeal({});
  const background = refusedInBackground();
  vi.spyOn(store, 'checkEverything').mockImplementation(async () => {
    await background.read();
    return ok(undefined) as never;
  });
  await background.startIn(() => new CheckPolling().restart(store, dealId, 'deep', undefined));
  await vi.waitFor(() => expect(background.outcomes).toEqual(['unreachable']));
  expect(background.holder.waiting()).toBe(false);
});

it('fails an index watcher whose token is refused as unreachable, without waiting for sign-in', async () => {
  const background = refusedInBackground();
  const poll = async () => {
    if (!background.outcomes.length) await background.read();
    return ok(progress);
  };
  const { store, dealId } = await readyDeal({ docs: { poll } });
  await background.startIn(() => watchIndexing(store, dealId));
  await vi.waitFor(() => expect(background.outcomes).toEqual(['unreachable']));
  expect(background.holder.waiting()).toBe(false);
});
