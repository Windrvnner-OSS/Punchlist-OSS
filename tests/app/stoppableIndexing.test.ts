// @vitest-environment node
// #2009: starting a deal's indexing and looking for new documents only wait on work that outlives the caller. A stop
// ends the caller's wait at once with its reason; the start or the look goes on and is not cancelled.
import { expect, it, vi } from 'vitest';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { LookForNewDocuments } from '../../src/app/actions/lookForNewDocuments';
import { CreateDeal } from '../../src/app/commands/deals';
import { currentStopSignal } from '../../src/backend/signInToken';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';
import { inRequest } from './stopStandIn';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const FOLDERS = Array.from({ length: 40 }, (_, i) => ({
  path: `C:\\Deals\\Proseware\\Folder ${i + 1}`, label: `Folder ${i + 1}`, files: 250, size: '0.5 GB',
}));
const STOPPED = { ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The connection closed' } };

async function dealWithFolders(stopping?: AbortSignal) {
  const made = make({ stopping });
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
  const dealId = Object.values(made.store.get().deals)[0].id;
  return { ...made, dealId };
}

/** A deal whose indexing has ended, so a look for new documents asks the service. */
async function readyDeal() {
  const made = await dealWithFolders();
  await IndexDeal.run(made.store, { dealId: made.dealId });
  await vi.waitFor(async () => {
    await made.store.services.docs.poll(made.dealId);
    expect(made.store.get().deals[made.dealId].stage).toBe('ready');
  }, { timeout: 5000, interval: 20 });
  return made;
}

/** A service call held until the test lets it go; `calls` counts the calls and `ended` says it was let go. */
function heldCall<T>(answer: T) {
  const held = { calls: 0, ended: false, release: () => {} };
  const call = () => new Promise<T>((done) => {
    held.calls++;
    held.release = () => {
      held.ended = true;
      done(answer);
    };
  });
  return { held, call };
}

it('a stopped index start ends the caller\'s wait, and the start it made goes on', async () => {
  const { store, dealId } = await dealWithFolders();
  const index = store.services.docs.index;
  const { held, call } = heldCall(ok(undefined));
  store.services.docs.index = call as never;
  const caller = new AbortController();
  const started = inRequest(caller, () => IndexDeal.run(store, { dealId }));
  await vi.waitFor(() => expect(held.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect(await started).toEqual(STOPPED);
  // the start was not cancelled: it is still waiting, and lands when it ends
  expect(held.ended).toBe(false);
  store.services.docs.index = index;
  held.release();
  expect(held.ended).toBe(true);
  expect(store.get().deals[dealId].stage).toBe('indexing');
});

it('an index start runs under the host\'s stop only, never the caller\'s', async () => {
  const host = new AbortController();
  const { store, dealId } = await dealWithFolders(host.signal);
  const seen: (AbortSignal | undefined)[] = [];
  store.services.docs.index = (async () => {
    seen.push(currentStopSignal());
    return ok(undefined);
  }) as never;
  await inRequest(new AbortController(), () => IndexDeal.run(store, { dealId }));
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBe(host.signal);
});

it('a stopped look for new documents ends the caller\'s wait, and the look goes on for others', async () => {
  const { store, dealId } = await readyDeal();
  const { held, call } = heldCall(ok('same' as const));
  store.services.docs.freshen = call as never;
  const first = new AbortController();
  const looking = inRequest(first, () => LookForNewDocuments.run(store, { dealId }));
  await vi.waitFor(() => expect(held.calls).toBe(1));
  const second = inRequest(new AbortController(), () => LookForNewDocuments.run(store, { dealId }));
  first.abort(new Error('The connection closed'));
  expect(await looking).toEqual(STOPPED);
  held.release();
  // the second caller joined the same look and still gets how it ended
  expect(await second).toEqual(ok({ outcome: 'same' }));
  expect(held.calls).toBe(1);
});

it('the Store drain waits for an index start whose caller stopped waiting on it', async () => {
  const { store, dealId } = await dealWithFolders();
  const { held, call } = heldCall(ok(undefined));
  store.services.docs.index = call as never;
  const caller = new AbortController();
  const started = inRequest(caller, () => IndexDeal.run(store, { dealId }));
  await vi.waitFor(() => expect(held.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect(await started).toEqual(STOPPED);
  let drained = false;
  const drain = store.quiesce().then(() => { drained = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(drained).toBe(false);
  held.release();
  await drain;
});
