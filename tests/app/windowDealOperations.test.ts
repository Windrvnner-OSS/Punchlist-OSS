// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { CreateDeal, RecordIndexingProgress } from '../../src/app/commands/deals';
import { beginIndexing, watchIndexing } from '../../src/app/indexing';
import { fail, ok, type Result } from '../../src/domain/result';
import type { ChecklistRow, CheckSummary, DocumentService } from '../../src/ports';
import { deal, make } from './conversationsKit';
import { deferred } from '../desktop/hostLifecycleHarness';
type IndexPoll = Extract<Awaited<ReturnType<DocumentService['poll']>>, { ok: true }>['value'];

test('the window session opens a deal with its checklist', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const checklist = vi.spyOn(store.services.ai, 'checklist');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const result = await session.dispatch({ name: 'LoadDeal', input: { dealId, view: 'checklist' } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'action' } });
    expect(checklist).toHaveBeenCalledExactlyOnceWith(dealId);
    expect(store.get().checklists[dealId]).toBeDefined();
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('the window route loads and freshens a ready deal', async () => {
  const freshen = vi.fn(async () => ok('unknown' as const));
  const { store } = make({ docs: { freshen } });
  const dealId = await deal(store);
  const load = vi.spyOn(store, 'loadDeal');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    expect(await session.dispatch({ name: 'LoadDeal', input: { dealId, view: 'route' } }))
      .toMatchObject({ ok: true });
    expect(load).toHaveBeenCalledExactlyOnceWith(dealId);
    expect(freshen).toHaveBeenCalledExactlyOnceWith(dealId, undefined);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('concurrent window checklist reads share the pending result', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const checklist = vi.spyOn(store.services.ai, 'checklist');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await Promise.all([
      session.dispatch({ name: 'LoadDeal', input: { dealId, view: 'checklist' } }),
      session.dispatch({ name: 'RefreshChecklist', input: { dealId } }),
    ]);
    expect(checklist).toHaveBeenCalledExactlyOnceWith(dealId);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('a window check forwards the requested depth and remaining scope', async () => {
  const checkAll = vi.fn().mockResolvedValue({
    ok: true,
    value: { at: '2026-11-09T16:00:00.000Z', items: 0, findings: 0, toReassess: 0, newFindings: 0 },
  });
  const { store } = make({ ai: { checkAll } });
  const dealId = await deal(store);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const result = await session.dispatch({ name: 'CheckEverything', input: { dealId, deep: true, onlyLeft: true } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'action' } });
    expect(checkAll).toHaveBeenCalledExactlyOnceWith({ dealId, deep: true, only: 'left' });
    expect(store.get().checks[dealId]?.busy).toBeUndefined();
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('a polled deep restart waits for the active quick check and starts once', async () => {
  const quickStarted = deferred<void>();
  const deepStarted = deferred<void>();
  const quickResult = deferred<Result<CheckSummary>>();
  const summary: CheckSummary = {
    at: '2026-11-09T16:00:00.000Z', items: 0, findings: 0, toReassess: 0, newFindings: 0,
    sample: null, offerDeep: false,
  };
  const checkAll = vi.fn(async ({ deep }: { deep?: boolean }) => {
    if (deep) {
      deepStarted.resolve();
      return ok(summary);
    }
    quickStarted.resolve();
    return quickResult.promise;
  });
  const { store } = make({ ai: { checkAll, checked: undefined } });
  const dealId = await deal(store);
  const checked = vi.fn()
    .mockResolvedValueOnce(ok({ at: null, offerDeep: null, ended: { restart: 'deep' } }))
    .mockResolvedValue(ok({ at: null, offerDeep: null }));
  store.services.ai.checked = checked;
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const checking = session.dispatch({ name: 'CheckEverything', input: { dealId } });
    await quickStarted.promise;
    const poll = { name: 'PollDealCheck', input: { dealId } };
    await Promise.all([session.dispatch(poll), session.dispatch(poll)]);
    const pollsWhileBusy = checked.mock.calls.length;
    quickResult.resolve(ok(summary));
    await checking;
    expect(pollsWhileBusy).toBe(1);
    expect(store.get().checks[dealId]?.busy).toBe('deep');
    await deepStarted.promise;
    expect(checkAll.mock.calls).toEqual([[{ dealId, deep: false }], [{ dealId, deep: true }]]);
  } finally {
    quickResult.resolve(ok(summary));
    session.dispose();
    await store.quiesce();
  }
});

test('signed-out Resume starts the committed folders through the window session', async () => {
  const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
  const index = vi.fn(async () => ok(undefined));
  const { store } = make({ docs: { index } });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Indexing', folders: [folder] });
  const current = Object.values(store.get().deals)[0];
  store.activity({ indexStalled: [current.id] });
  vi.spyOn(store, 'readOnly').mockReturnValue('Sign in first');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    expect(await session.dispatch({ name: 'IndexDeal', input: { dealId: current.id } })).toMatchObject({ ok: true });
    expect(index).toHaveBeenCalledExactlyOnceWith(current.id, current.folders);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('availability projection changes only when supported deal operations change', async () => {
  const { store } = make();
  try {
    const before = store.get().dealCapabilities;
    expect(before).toEqual({ checklist: true, checkAll: true });
    const replacement = vi.fn(store.services.ai.checkAll!);
    store.services.ai.checkAll = replacement;
    expect(store.get().dealCapabilities).toBe(before);
    store.services.ai.checkAll = undefined;
    expect(store.get().dealCapabilities).toEqual({ checklist: true, checkAll: false });
  } finally {
    await store.quiesce();
  }
});

test('a superseded checklist read waits for the current rows before its callers settle', async () => {
  const first = deferred<Result<ChecklistRow[]>>();
  const second = deferred<Result<ChecklistRow[]>>();
  const entered = deferred<void>();
  const checklist = vi.fn()
    .mockImplementationOnce(() => { entered.resolve(); return first.promise; })
    .mockImplementationOnce(() => second.promise);
  const { store } = make({ ai: { checklist } });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Checklist read', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  vi.useFakeTimers();
  let settled = false;
  const reading = store.refreshChecklist(dealId).then(() => { settled = true; });
  try {
    await entered.promise;
    const newer = store.refreshChecklist(dealId, true);
    first.resolve(fail({ kind: 'failed', message: 'Old checklist refused' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    const rows: ChecklistRow[] = [{ id: 'current', text: 'New row', result: 'satisfied', docs: [] }];
    second.resolve(ok(rows));
    await Promise.all([reading, newer]);
    expect(store.get().checklists[dealId]).toEqual(rows);
  } finally {
    second.resolve(ok([]));
    await reading;
    vi.useRealTimers();
    await store.quiesce();
  }
});

test('distinct committed folder subsets queue behind each other without losing their selection', async () => {
  const folders = ['First', 'Second'].map((label) => ({ path: `C:\\${label}`, label, files: 1, size: '1 MB' }));
  const entered = deferred<void>();
  const release = deferred<Result<void>>();
  const index = vi.fn().mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  }).mockResolvedValue(ok(undefined));
  const { store } = make({ docs: { index } });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Indexing subsets', folders });
  const current = Object.values(store.get().deals)[0];
  const first = beginIndexing(store, current.id, [current.folders[0]]);
  try {
    await entered.promise;
    const equivalent = beginIndexing(store, current.id, [current.folders[0]]);
    const distinct = beginIndexing(store, current.id, [current.folders[1]]);
    expect(index).toHaveBeenCalledTimes(1);
    release.resolve(ok(undefined));
    expect(await Promise.all([first, equivalent, distinct])).toEqual([ok(undefined), ok(undefined), ok(undefined)]);
    expect(index.mock.calls).toEqual(current.folders.map((folder) => [current.id, [folder]]));
  } finally {
    release.resolve(ok(undefined));
    await store.quiesce();
  }
});

test('a late stopped poll cannot undo a completed manual start', async () => {
  const firstPoll = deferred<Result<IndexPoll>>();
  const entered = deferred<void>();
  const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
  const indexed = { ...folder, indexed: 1, reviewed: 0 };
  const poll = vi.fn().mockImplementationOnce(() => {
    entered.resolve();
    return firstPoll.promise;
  }).mockResolvedValue(ok({ folders: [indexed], log: [], done: true }));
  const index = vi.fn(async () => ok(undefined));
  const { store } = make({ docs: { index, poll } });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Restart', folders: [folder] });
  const dealId = Object.keys(store.get().deals)[0];
  store.activity({ indexStalled: [dealId] });
  const following = watchIndexing(store, dealId);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await entered.promise;
    expect(await session.dispatch({ name: 'IndexDeal', input: { dealId } })).toMatchObject({ ok: true });
    firstPoll.resolve(ok({ folders: [{ ...indexed, indexed: 0 }], log: [], stopped: true, done: false }));
    await following;
    expect(index).toHaveBeenCalledTimes(1);
    expect(store.get().deals[dealId]?.stage).toBe('ready');
    expect(store.get().deals[dealId]?.folders[0]?.indexed).toBe(1);
    expect(store.get().ui.indexStalled).not.toContain(dealId);
  } finally {
    firstPoll.resolve(ok({ folders: [indexed], log: [], done: true }));
    session.dispose();
    await store.quiesce();
  }
});

test.each([
  { name: 'LoadDeal', input: { dealId: 'missing', view: 'full' } },
  { name: 'LoadDeal', input: { dealId: 'missing', view: 'checklist' } },
  { name: 'IndexDeal', input: { dealId: 'missing' } },
  { name: 'CheckEverything', input: { dealId: 'missing' } },
])('$name reports an unknown deal', async (request) => {
  const { store } = make();
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    expect(await session.dispatch(request)).toMatchObject({
      ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' },
    });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('Resume restarts committed folders on a ready deal', async () => {
  const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
  const index = vi.fn(async () => ok(undefined));
  const { store } = make({ docs: { index } });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Room', folders: [folder] });
  const { id: dealId, folders } = Object.values(store.get().deals)[0];
  await store.dispatch(RecordIndexingProgress, {
    dealId, folders: [{ ...folders[0], indexed: 1 }], log: [], done: true,
  });
  const ready = store.get().deals[dealId];
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    expect(ready.stage).toBe('ready');
    expect(await session.dispatch({ name: 'IndexDeal', input: { dealId: ready.id } })).toMatchObject({ ok: true });
    expect(index).toHaveBeenCalledExactlyOnceWith(ready.id, ready.folders);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
