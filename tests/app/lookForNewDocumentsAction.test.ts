import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// Looking for new documents is an action: it waits for the run it starts and records its counts.
import { whenIndexed } from './indexingTestCompletion';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { control } from '../../src/control';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CATALOG } from '../fixtures/catalogEntries';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { LookForNewDocuments } from '../../src/app/actions/lookForNewDocuments';
import { CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { freshen, FOLDER_CHECK } from '../../src/app/folderWatch';
import { beginIndexing } from '../../src/app/indexing';
import { chained } from '../../src/domain/errors';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { fail, failureText, ok, type Result } from '../../src/domain/result';
import type { DocumentService } from '../../src/ports';
import { make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const watchSettings = vi.hoisted(() => ({ failedPolls: 30 }));

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      limits: {
        ...actual.control.limits,
        get folderWatchFailedPolls() { return watchSettings.failedPolls; },
      },
      timings: {
        ...actual.control.timings,
        folderWatchStuck: 40,
      },
    },
  };
});

type Freshen = NonNullable<DocumentService['freshen']>;
const FOLDERS = [
  { path: 'C:\\Deals\\Proseware\\VDR export', label: 'Data room', files: 900, size: '2.0 GB' },
  { path: 'C:\\Deals\\Proseware\\Legal', label: 'Legal', files: 420, size: '0.9 GB' },
];
const POLL_WAIT = FOLDER_CHECK.poll;

beforeEach(() => { FOLDER_CHECK.poll = 5; });
afterEach(() => { FOLDER_CHECK.poll = POLL_WAIT; });

/** A deal whose indexing has ended, with the service's `freshen` replaced by `freshen` (the stand-in). */
async function readyDeal(freshen?: (made: Awaited<ReturnType<typeof make>>, dealId: string) => Freshen) {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const { store } = made;
  await IndexDeal.run(store, { dealId });
  await whenIndexed(store, dealId);
  if (freshen) store.services.docs = { ...store.services.docs, freshen: freshen(made, dealId) };
  return { ...made, dealId };
}

const running: Freshen = async () => ok('running' as const);

describe('the look for new documents action', () => {
  it('is a catalog action that requires no confirmation', () => {
    const found = CATALOG.find((entry) => entry.name === 'LookForNewDocuments');
    expect(found).toBe(LookForNewDocuments);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('gives same when the service says nothing changed', async () => {
    const { store, dealId } = await readyDeal(() => async () => ok('same' as const));
    expect(await LookForNewDocuments.run(store, { dealId })).toEqual({ ok: true, value: { outcome: 'same' } });
  });

  it('follows the run it starts, records its counts and gives finished', async ({ onTestFinished }) => {
    const { store, dealId } = await readyDeal(() => running);
    // the deal's recorded counts fall behind what the data room has indexed
    const behind = store.get().deals[dealId].folders.map((folder) => ({ ...folder, indexed: 0 }));
    await store.dispatch(RecordIndexingProgress, { dealId, folders: behind, log: [], done: true }, { quiet: true });
    expect(store.get().deals[dealId].folders[0].indexed).toBe(0);
    const session = createCatalogSession(store);
    onTestFinished(() => session.dispose());
    const result = await session.dispatch({ name: 'LookForNewDocuments', input: { dealId } });
    expect(result).toEqual(ok({ kind: 'action', data: { outcome: 'finished' } }));
    expect(store.get().deals[dealId].folders.map((folder) => folder.indexed)).toEqual([900, 420]);
  });

  it('passes on the refusal when the counts cannot be written, not finished', async () => {
    const { store, dealId } = await readyDeal(() => running);
    const behind = store.get().deals[dealId].folders.map((folder) => ({ ...folder, indexed: 0 }));
    await store.dispatch(RecordIndexingProgress, { dealId, folders: behind, log: [], done: true }, { quiet: true });
    const refusal = { kind: 'rejected' as const, message: 'another PC wrote first' };
    const dispatch = store.dispatch.bind(store);
    const wait = store.wait.bind(store);
    let attempts = 0;
    let backoffs = 0;
    store.dispatch = async (command, input, options, beforePlanning) => {
      if (command !== RecordIndexingProgress) return dispatch(command, input, options, beforePlanning);
      attempts++;
      return { ok: false, error: refusal };
    };
    store.wait = async (delay) => {
      if (delay !== control.timings.recordWait) return wait(delay);
      backoffs++;
    };
    expect(await LookForNewDocuments.run(store, { dealId })).toEqual({ ok: false, error: refusal });
    expect(attempts).toBe(control.limits.recordTries);
    expect(backoffs).toBe(attempts);
  });

  it('still sets the deal\'s counts to what was indexed when the service says same', async () => {
    const sameFreshen = () => async () => ok('same' as const);
    const { store, dealId } = await readyDeal(sameFreshen);
    const fallBehind = async () => {
      const behind = store.get().deals[dealId].folders.map((folder) => ({ ...folder, indexed: 0 }));
      await store.dispatch(RecordIndexingProgress, { dealId, folders: behind, log: [], done: true }, { quiet: true });
      expect(store.get().deals[dealId].folders.map((folder) => folder.indexed)).toEqual([0, 0]);
    };
    await fallBehind();
    await freshen(store, dealId);
    expect(store.get().deals[dealId].folders.map((folder) => folder.indexed)).toEqual([900, 420]);
    await fallBehind();
    const result = await LookForNewDocuments.run(store, { dealId });
    expect(result).toEqual({ ok: true, value: { outcome: 'same' } });
    expect(store.get().deals[dealId].folders.map((folder) => folder.indexed)).toEqual([900, 420]);
  });

  it('records settled siblings when the remaining file is deferred to the next look', async () => {
    const { store, dealId } = await readyDeal(() => running);
    const folders = store.get().deals[dealId].folders.map((folder) => ({ ...folder, indexed: 20 }));
    const log = ['Growing.pdf: still changing, read at the next look'];
    store.services.docs.poll = async () => ok({ folders, log, done: false, deferred: true });
    const result = await LookForNewDocuments.run(store, { dealId });
    expect(result).toEqual(ok({ outcome: 'deferred' }));
    expect(store.get().deals[dealId]).toMatchObject({ stage: 'ready', folders, log });
    expect(store.get().ui.indexStalled ?? []).not.toContain(dealId);
  });

  it('gives stopped when a poll says the data room stopped answering', async () => {
    const { store, dealId } = await readyDeal(() => running);
    store.services.docs.poll = async () => ok({ folders: [], log: [], done: false, stopped: true });
    expect(await LookForNewDocuments.run(store, { dealId })).toEqual({ ok: true, value: { outcome: 'stopped' } });
  });

  it('gives gaveUp after thirty failed polls', async () => {
    const { store, dealId } = await readyDeal(() => running);
    store.services.docs.poll = async () => ({ ok: false, error: { kind: 'failed', message: 'no answer' } });
    expect(await LookForNewDocuments.run(store, { dealId })).toEqual({ ok: true, value: { outcome: 'gaveUp' } });
  });

  it('is rejected when the folders are unknown on this PC', async () => {
    const { store, dealId } = await readyDeal(() => async () => ok('unknown' as const));
    const result = await LookForNewDocuments.run(store, { dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(result.ok === false && result.error.message).toContain('the service cannot look for new documents');
  });

  it('is rejected while the deal is still being indexed', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: FOLDERS });
    const dealId = Object.values(made.store.get().deals)[0].id;
    expect(made.store.get().deals[dealId].stage).toBe('indexing');
    made.store.services.docs = { ...made.store.services.docs, freshen: running };
    const result = await LookForNewDocuments.run(made.store, { dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  });

  it('returns the service\'s own text when freshen fails', async () => {
    const error = { kind: 'unreachable' as const, message: 'room is shut' };
    const failing: Freshen = async (): Promise<Result<'same'>> => ({ ok: false, error });
    const { store, dealId } = await readyDeal(() => failing);
    expect(await LookForNewDocuments.run(store, { dealId }))
      .toEqual({ ok: false, error });
  });

  it('fails with the thrown text when freshen throws', async () => {
    const { store, dealId } = await readyDeal(() => async () => { throw new Error('freshen gone'); });
    expect(await LookForNewDocuments.run(store, { dealId }))
      .toEqual({ ok: false, error: { kind: 'failed', message: 'freshen gone' } });
  });

  it('lets a second call join the first and get the same outcome', async () => {
    let calls = 0;
    const slowSame: Freshen = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return ok('same' as const);
    };
    const { store, dealId } = await readyDeal(() => slowSame);
    const [first, second] = await Promise.all([
      LookForNewDocuments.run(store, { dealId }),
      LookForNewDocuments.run(store, { dealId }),
    ]);
    expect(first).toEqual({ ok: true, value: { outcome: 'same' } });
    expect(second).toEqual(first);
    expect(calls).toBe(1);
  });

  it('is not found for an unknown deal', async () => {
    const { store } = await readyDeal();
    expect(await LookForNewDocuments.run(store, { dealId: 'missing' }))
      .toEqual({ ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' } });
  });
});

it('keeps the complete watcher exception without marking the folder look finished', async () => {
  const { store, dealId } = await readyDeal(() => running);
  const driver = Object.assign(new Error('Share disconnected'), { provider: 'Stand-in', model: 'test-model' });
  store.services.docs.poll = async () => fail({ kind: 'unreachable', message: 'Poll refused' });
  vi.spyOn(store, 'wait').mockRejectedValueOnce(chained('Wait for poll', driver));
  const result = await LookForNewDocuments.run(store, { dealId });
  expect(!result.ok && failureText(result.error)).toContain('Stand-in (test-model): Wait for poll: Share disconnected');
});

it.each([true, false])('records a detached indexing watcher exception once (started: %s)', async (started) => {
  const { store, dealId } = await readyDeal();
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  onTestFinished(() => installErrorNotes(undefined));
  const driver = Object.assign(new Error('Share disconnected'), { provider: 'Stand-in', model: 'test-model' });
  store.services.docs.index = async () => started
    ? ok(undefined)
    : fail({ kind: 'unreachable', message: 'Start refused' });
  store.services.docs.poll = async () => fail({ kind: 'unreachable', message: 'Poll refused' });
  vi.spyOn(store, 'wait').mockRejectedValueOnce(chained('Wait for index poll', driver));
  const result = await beginIndexing(store, dealId, store.get().deals[dealId].folders);
  expect(result?.ok).toBe(started);
  const errors = () => notes.filter(({ text }) => text.includes('Wait for index poll')).map(({ text }) => text);
  await expect.poll(errors).toEqual(['Stand-in (test-model): Wait for index poll: Share disconnected']);
});

it('stops following at the configured number of consecutive failed polls', async ({ onTestFinished }) => {
  const { store, dealId } = await readyDeal(() => running);
  watchSettings.failedPolls = 2;
  onTestFinished(() => { watchSettings.failedPolls = 30; });
  const refused = fail({ kind: 'unreachable', message: 'Poll refused' });
  const poll = vi.fn<DocumentService['poll']>()
    .mockResolvedValueOnce(refused)
    .mockResolvedValueOnce(ok({ folders: [], log: [], done: false }))
    .mockResolvedValue(refused);
  store.services.docs.poll = poll;
  expect(await LookForNewDocuments.run(store, { dealId })).toEqual(ok({ outcome: 'gaveUp' }));
  expect(poll).toHaveBeenCalledTimes(4);
});

it('stops after the configured time without indexing progress', async () => {
  const { store, dealId } = await readyDeal(() => running);
  let now = 0;
  vi.spyOn(store, 'now').mockImplementation(() => now);
  const folders = store.get().deals[dealId].folders;
  const poll = vi.fn(async () => ok({ folders, log: [], done: false }));
  store.services.docs.poll = poll;
  vi.spyOn(store, 'wait').mockImplementation(async () => { now += 5; });
  expect(await LookForNewDocuments.run(store, { dealId })).toEqual(ok({ outcome: 'gaveUp' }));
  expect(now).toBe(45);
  poll.mockResolvedValue(ok({ folders, log: [], done: true }));
  expect(await LookForNewDocuments.run(store, { dealId })).toEqual(ok({ outcome: 'finished' }));
});
