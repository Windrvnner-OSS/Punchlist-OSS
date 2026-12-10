// @vitest-environment node
// Starting a deal's indexing is an action: it returns whether the start was taken, as data.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { CreateDeal, DeleteDeal } from '../../src/app/commands/deals';
import { RETRY } from '../../src/app/indexing';
import { make } from './dealKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const FOLDERS = [
  { path: 'C:\\Deals\\Proseware\\VDR export', label: 'Data room', files: 900, size: '2.0 GB' },
  { path: 'C:\\Deals\\Proseware\\Legal', label: 'Legal', files: 420, size: '0.9 GB' },
  { path: 'C:\\Deals\\Proseware\\Finance', label: 'Finance', files: 280, size: '0.6 GB' },
];
const FIRST_WAIT = RETRY.first;

afterEach(() => { RETRY.first = FIRST_WAIT; });

async function dealWithFolders() {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
  const dealId = Object.values(made.store.get().deals)[0].id;
  return { ...made, dealId };
}

/** Drive the run the action started to its end, and wait until the app has let go of it. */
async function finishRun(made: Awaited<ReturnType<typeof dealWithFolders>>) {
  const { store, dealId } = made;
  await vi.waitFor(async () => {
    await store.services.docs.poll(dealId);
    expect(store.get().deals[dealId].stage).not.toBe('indexing');
    expect(store.get().indexing[dealId]).toBeUndefined();
  }, { timeout: 5000, interval: 20 });
}

describe('the index deal action', () => {
  it('is in the catalog as an action that the window does not ask about', () => {
    const found = CATALOG.find((entry) => entry.name === 'IndexDeal');
    expect(found).toBe(IndexDeal);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('starts the deal\'s three folders, and the poll then reports them', async () => {
    const made = await dealWithFolders();
    const result = await IndexDeal.run(made.store, { dealId: made.dealId });
    expect(result).toEqual({ ok: true, value: { started: true } });
    const polled = await made.store.services.docs.poll(made.dealId);
    expect(polled.ok && polled.value.folders.map((folder) => folder.path)).toEqual(FOLDERS.map((f) => f.path));
    await finishRun(made);
  });

  it('takes only a deal, and indexes every unfinished folder of it', async () => {
    expect(Object.keys((IndexDeal.input as any).shape)).toEqual(['dealId']);
    const made = await dealWithFolders();
    await IndexDeal.run(made.store, { dealId: made.dealId });
    const polled = await made.store.services.docs.poll(made.dealId);
    expect(polled.ok && polled.value.folders).toHaveLength(FOLDERS.length);
    await finishRun(made);
    expect(made.store.get().deals[made.dealId].stage).toBe('ready');
  });

  it('returns the service\'s refusal and marks the deal stalled while retries go on', async () => {
    RETRY.first = 1;
    const made = await dealWithFolders();
    made.opts.failures = new Set(['roomAway']);
    const result = await IndexDeal.run(made.store, { dealId: made.dealId });
    expect(result).toEqual({
      ok: false,
      error: { kind: 'notFound', message: `${FOLDERS[0].path} could not be opened on this PC` },
    });
    expect(made.store.get().ui.indexStalled).toContain(made.dealId);
    expect(made.store.get().ui.indexWaiting[made.dealId]).toBe('away');
    await made.store.dispatch(DeleteDeal, { dealId: made.dealId, typedName: 'Project Proseware' }, { quiet: true });
    await vi.waitFor(() => expect(made.store.get().ui.indexWaiting[made.dealId]).toBeUndefined());
  });

  it('fails with the thrown text when the service throws', async () => {
    const made = await dealWithFolders();
    made.store.services.docs.index = async () => { throw new Error('index gone'); };
    const result = await IndexDeal.run(made.store, { dealId: made.dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed', message: 'index gone' } });
  });

  it('refuses a deal that is already ready, and starts nothing', async () => {
    const made = await dealWithFolders();
    await IndexDeal.run(made.store, { dealId: made.dealId });
    await finishRun(made);
    expect(made.store.get().deals[made.dealId].stage).toBe('ready');
    const result = await IndexDeal.run(made.store, { dealId: made.dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(!result.ok && result.error.message).toContain('LookForNewDocuments');
    expect(made.store.get().indexing[made.dealId]).toBeUndefined();
    expect(made.store.get().ui.indexStalled ?? []).not.toContain(made.dealId);
  });

  it('is not found for an unknown deal', async () => {
    const { store } = await dealWithFolders();
    const result = await IndexDeal.run(store, { dealId: 'missing' });
    expect(result).toEqual({ ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' } });
  });
});

function deferOne(made: Awaited<ReturnType<typeof dealWithFolders>>) {
  const { store, dealId } = made;
  const folders = store.get().deals[dealId].folders.map((folder) => ({ ...folder, indexed: 20 }));
  const log = ['Growing.pdf: still changing, read at the next look'];
  store.services.docs.poll = async () => ({ ok: true, value: { folders, log, done: false, deferred: true } });
}

it('records settled siblings after explicit indexing without stalling or restarting', async () => {
  const made = await dealWithFolders();
  const { store, dealId } = made;
  deferOne(made);
  const start = vi.spyOn(store.services.docs, 'index');
  await IndexDeal.run(store, { dealId });
  try {
    await finishRun(made);
    expect(store.get().deals[dealId].folders[0].indexed).toBe(20);
    expect(store.get().ui.indexStalled ?? []).not.toContain(dealId);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    if (store.get().deals[dealId].stage === 'indexing') {
      await store.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware' }, { quiet: true });
    }
  }
}, 10_000);
