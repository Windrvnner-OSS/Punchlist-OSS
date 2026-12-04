import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { Store } from '../../src/app/store';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { noticeActions } from '../../src/app/undoNotice';
import { prepareWindowRuntime } from '../../src/app/windowRuntime';
import { windowLocal } from '../../src/backend/windowLocal';
import { fail, resultValue } from '../../src/domain/result';
import { connectWindowLocal } from '../../src/shell/windowLocal';
import { memFolder } from '../adapters/memFolder';
import { emptyDeal, make } from './dealKit';
import { followRailPreferences } from '../../src/app/railPreferences';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { expect, it, vi } from 'vitest';

it('refuses fresh window dispatch, confirmation and notice actions after retirement and re-entry', async () => {
  const { retireWindowCatalog, windowCatalog } = await import('../../src/app/windowCatalog');
  const { make } = await import('./dealKit');
  const { store } = make();
  const catalog = windowCatalog(store);
  retireWindowCatalog(store);
  const reentered = windowCatalog(store);
  const stale = { ok: false, error: { kind: 'notFound', message: 'Catalog session is no longer available' } };
  expect(await reentered.dispatch({ name: 'Retry', input: { opId: '' } })).toMatchObject(stale);
  expect(await catalog.dispatch({ name: 'RunNotice', input: { intentId: undefined } })).toMatchObject(stale);
  expect(await catalog.confirm('old-receipt', { kind: 'approve' })).toMatchObject({
    ok: false, error: { kind: 'notFound' },
  });
});

it('refuses an issued receipt and a visible notice while held and after the same path returns', async () => {
  const { make, emptyDeal, ids } = await import('./dealKit');
  const { createCatalogSession } = await import('../../src/app/dispatchCatalog');
  const { bindFolderRuntime, replaceWindowFolder } = await import('../../src/app/folderReplacement');
  const { ok } = await import('../../src/domain/result');
  const { deferred } = await import('../desktop/hostLifecycleHarness');
  const fixture = make();
  const dealId = await emptyDeal(fixture);
  const { store, repo } = fixture;
  const opId = ids.next('op');
  const operation = {
    id: opId, dealId, command: 'EditDeal', state: 'interrupted' as const,
    startedAt: store.services.clock.now(), targets: [dealId], input: { dealId, name: 'Revised' }, baseRevs: {},
  };
  expect(await repo.transaction({ writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }] }))
    .toMatchObject({ ok: true });
  store['set']({ ...store.get(), ops: { ...store.get().ops, [opId]: operation } });
  const run = vi.fn(async () => ok({ kind: 'action' as const, data: null }));
  const notice = store['noticeIntents'].create('Reload', 'local', run);
  store.toast('Saved choice awaits reload', 'warn', notice, 'stays');

  let generation = 0;
  bindFolderRuntime(store, { active: () => generation === 0, checkpoint: () => true, freeze: vi.fn() });
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  const receipt = await session.dispatch({ name: 'DiscardOperation', input: { opId } });
  if (!receipt.ok || receipt.value.kind !== 'confirmation') throw new Error('Expected a real discard receipt');
  const token = receipt.value.receipt;
  const approve = () => session.confirm(token, { kind: 'approve' });
  const runNotice = () => session.dispatch({ name: 'RunNotice', input: { intentId: notice.intentId } });
  const reply = deferred<void>();
  const switching = replaceWindowFolder(store, async () => {
    await reply.promise;
    return ok(undefined);
  });
  expect(await approve()).toMatchObject({ ok: false, error: { kind: 'failed' } });
  expect(await runNotice()).toMatchObject({ ok: false, error: { kind: 'failed' } });
  generation += 2;
  reply.resolve();
  await switching;
  expect(await approve()).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await runNotice()).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(run).not.toHaveBeenCalled();
  expect(await repo.get('op', opId)).toMatchObject({ ok: true, value: { envelope: { data: operation } } });
  store.dispose();
});

it('lets an admitted write finish and refuses a queued continuation after replacement', async () => {
  const { make, emptyDeal } = await import('./dealKit');
  const { EditDeal } = await import('../../src/app/commands/deals');
  const { bindFolderRuntime } = await import('../../src/app/folderReplacement');
  const { deferred } = await import('../desktop/hostLifecycleHarness');
  const fixture = make();
  const dealId = await emptyDeal(fixture);
  const { store, repo } = fixture;
  let active = true;
  bindFolderRuntime(store, { active: () => active, checkpoint: () => true, freeze: vi.fn() });
  const entered = deferred<void>();
  const finish = deferred<void>();
  const write = repo.transaction.bind(repo);
  vi.spyOn(repo, 'transaction').mockImplementation(async (transaction) => {
    const durable = await write(transaction);
    if (transaction.writes.some((entry) => entry.kind === 'deal' && entry.id === dealId)) {
      entered.resolve();
      await finish.promise;
    }
    return durable;
  });

  const admitted = store.dispatch(EditDeal, { dealId, counterparty: 'First edit' });
  await entered.promise;
  const queued = store.dispatch(EditDeal, { dealId, counterparty: 'Queued edit' });
  active = false;
  finish.resolve();
  expect(await admitted).toMatchObject({ ok: true });
  expect(await queued).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await repo.get('deal', dealId)).toMatchObject({
    ok: true, value: { envelope: { data: { counterparty: 'First edit' } } },
  });
  store.dispose();
});

async function holdBootStage(stage: 'session' | 'deals' | 'journal' | 'repair') {
  const { make, ids } = await import('./dealKit');
  const { deferred } = await import('../desktop/hostLifecycleHarness');
  const { store, repo } = make();
  const refused = { ok: false, error: { kind: 'failed', message: 'Read refused' } } as const;
  const load = store.services.session.load.bind(store.services.session);
  const read = repo.list.bind(repo);
  const transaction = repo.transaction.bind(repo);
  const session = vi.spyOn(store.services.session, 'load');
  const list = vi.spyOn(repo, 'list');
  const write = vi.spyOn(repo, 'transaction');
  const watch = store.services.local.watch = vi.fn(() => () => {});
  const gate = deferred<void>();
  const held = deferred<void>();
  const hold = async () => {
    held.resolve();
    await gate.promise;
  };
  if (stage === 'session') {
    session.mockResolvedValueOnce(refused).mockImplementationOnce(async () => { await hold(); return load(); });
  } else if (stage === 'repair') {
    const id = ids.next('op');
    await repo.transaction({ writes: [{ kind: 'op', id, expectedRev: null, data: {
      id, command: 'EditDeal', input: {}, state: 'pending', targets: [], baseRevs: {},
      startedAt: store.services.clock.now(),
    } }] });
    write.mockClear();
    write.mockResolvedValueOnce(refused).mockImplementationOnce(async (tx) => {
      await hold();
      return transaction(tx);
    });
  } else {
    const kind = stage === 'deals' ? 'deal' : 'op';
    let attempts = 0;
    list.mockImplementation(async (...args) => {
      if (args[0] === kind && ++attempts === 1) return refused;
      if (args[0] === kind && attempts === 2) await hold();
      return read(...args);
    });
  }

  return { store, session, list, write, watch, gate, held };
}

it.each(['session', 'deals', 'journal', 'repair'] as const)(
  'mounted Boot Retry resumes %s once while duplicate signals wait',
  async (stage) => {
    const { store, session, list, write, watch, gate, held } = await holdBootStage(stage);
    const send = (name: string) => windowCatalog(store).dispatch({ name, input: {} } as never);
    try {
      await store.boot();
      expect(store.get().boot.error).toBe('Read refused');
      const retry = send('RetryWindowBoot');
      // Missing admission returns before the retry reaches the held port.
      expect(await Promise.race([retry, held.promise.then(() => 'resuming failed stage')]))
        .toBe('resuming failed stage');
      const duplicate = send('RetryWindowBoot');
      const probe = send('ProbeWindow');
      gate.resolve();
      for (const result of await Promise.all([retry, duplicate, probe])) expect(result.ok).toBe(true);
      expect(store.get().boot.stage).toBe('ready');
      expect(watch).toHaveBeenCalledOnce();
      expect(session).toHaveBeenCalledTimes(stage === 'session' ? 2 : 1);
      if (stage === 'deals') expect(list.mock.calls.filter(([kind]) => kind === 'deal')).toHaveLength(2);
      if (stage === 'journal') expect(list.mock.calls.filter(([kind]) => kind === 'op')).toHaveLength(2);
      if (stage === 'repair') {
        expect(write).toHaveBeenCalledTimes(2);
        expect(Object.values(store.get().ops)).toMatchObject([{ state: 'interrupted' }]);
      }
    } finally {
      gate.resolve();
      store.dispose();
    }
  },
);

it('merges strict independent preference patches across a stale window revision', async () => {
  const persisted = windowLocal(memFolder(), vi.fn());
  const first = await localWindow(persisted);
  const second = await localWindow(persisted);
  first.setPrefs({ qaOpen: { deal: 'question' }, qaSeen: { deal: 'seen' } });
  await first.tookCopy('deal', 'recovered', { question: 'remapped' });
  const choices = { qaOpen: { deal: 'question', recovered: 'remapped' }, qaSeen: { deal: 'seen' } };
  const patch = (store: Store, input: unknown) =>
    createCatalogSession(store, { kind: 'desktop', window: true }).dispatch({ name: 'PatchPreferences', input });
  expect(await patch(first, { railGroup: 'Active', expanded: false })).toMatchObject({ ok: true });
  expect(await patch(second, { column: 'priority', hidden: true })).toMatchObject({ ok: true });
  expect(await patch(first, { theme: 'light' })).toMatchObject({ ok: true });
  const before = resultValue(persisted.snapshot());
  for (const input of [{ theme: 'dark', model: null }, { column: 'unknown', hidden: true }, { expanded: true }, {}]) {
    expect(await patch(second, input)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  }
  expect(resultValue(persisted.snapshot())).toEqual(before);
  const reloaded = await localWindow(persisted);
  expect(reloaded.get().prefs).toMatchObject({
    ...choices, railOpen: { Active: false }, hideCols: { priority: true }, theme: 'light',
  });
});

it.each([
  ['PatchPreferences', { theme: 'light' }, 'prefs'],
  ['DismissSuggestion', { answerId: 'a', questionId: 'q' }, 'notThese'],
] as const)('retries %s locally while signed out and consumes the intent once', async (name, input, key) => {
  const persisted = windowLocal(memFolder(), vi.fn());
  const store = await localWindow(persisted);
  const other = await localWindow(persisted);
  store.get().signin = { out: true, sso: true, apiKey: false };
  expect(store.readOnly()).toBeTruthy();
  const journal = vi.spyOn(store.services.repo, 'transaction');
  const catalog = createCatalogSession(store, { kind: 'desktop', window: true });
  const update = store.services.local.update!.bind(store.services.local);
  let refuse = true;
  vi.spyOn(store.services.local, 'update').mockImplementation((key, edit) =>
    refuse ? fail({ kind: 'storageFull', message: 'Disk full' }) : update(key, edit));
  expect(await catalog.dispatch({ name, input })).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  expect(persisted.read(key)).toBeNull();
  const intentId = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry')?.action?.intentId;
  expect(intentId).toBeTruthy();
  const retry = () => catalog.dispatch({ name: 'RunNotice', input: { intentId } });
  expect(await retry()).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  other.setPrefs({ landing: 'qa' });
  refuse = false;
  const pending = retry();
  expect(await retry()).toMatchObject({ ok: false, error: { reason: 'busy' } });
  expect(await pending).toMatchObject({ ok: true });
  expect(await retry()).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(persisted.read('prefs')).toMatchObject({ landing: 'qa', ...(key === 'prefs' ? input : {}) });
  if (key === 'notThese') expect(persisted.read(key)).toEqual(['a|q']);
  refuse = true;
  expect(await catalog.dispatch({ name, input })).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  const unusedId = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry')?.action?.intentId;
  expect(unusedId).toBeTruthy();
  expect(unusedId).not.toBe(intentId);
  catalog.dispose();
  refuse = false;
  const beforeRetiredRetry = resultValue(persisted.snapshot());
  expect(await catalog.dispatch({ name: 'RunNotice', input: { intentId: unusedId } }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(resultValue(persisted.snapshot())).toEqual(beforeRetiredRetry);
  expect(journal).not.toHaveBeenCalled();
});

it('returns a private Reload outcome once after a retained read refusal', async () => {
  const { store } = make();
  const imports = new MemoryKeptImports();
  prepareWindowRuntime(store, {
    imports: { read: async () => 'unavailable', write: imports.write.bind(imports) },
    retained: { localError: 'Window data refused', warnings: async () => [] },
  });
  const catalog = windowCatalog(store);
  await catalog.dispatch({ name: 'InitializeWindow', input: {} });
  await store.boot();
  expect(store.get().user).toBeDefined();
  const [local, kept] = store.get().ui.toasts;
  const intentId = local.action?.intentId;
  const unusedId = kept.action?.intentId;
  try {
    expect(intentId).toBeTruthy();
    expect(unusedId).toBeTruthy();
    const dispatch = vi.spyOn(catalog, 'dispatch');
    const run = () => catalog.dispatch({ name: 'RunNotice', input: { intentId } });
    const reload = vi.fn(() => expect(store.get().ui.toasts).not.toContain(local));
    const actions = noticeActions(store, catalog);
    const pending = actions.run(local, reload);
    expect(await run()).toMatchObject({ ok: false, error: { reason: 'busy' } });
    await pending;
    await expect(dispatch.mock.results[0].value).resolves.toEqual({ ok: true, value: { kind: 'reloadWindow' } });
    expect(await run()).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: false } });
  }
  expect(await catalog.dispatch({ name: 'RunNotice', input: { intentId: unusedId } }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
});

async function localWindow(persisted: ReturnType<typeof windowLocal>) {
  // Intentionally delay all watch delivery so every stale edit goes through the real bridge CAS loop.
  const local = resultValue(await connectWindowLocal({
    on: () => () => {},
    describe: async () => ({}),
    pathFor: () => '',
    call: async () => persisted.snapshot(),
    persist: (_group, _method, args) => persisted.put(...args as Parameters<typeof persisted.put>),
  }));
  const store = new Store({ ...make().store.services, local });
  await store.boot();
  return store;
}

it.each([false, undefined])('opens the rail for the route while respecting an opening choice of %s', async (saved) => {
  const made = make();
  const dealId = await emptyDeal(made);
  const { store } = made;
  const group = store.get().deals[dealId].group;
  store.setPrefs({ railOpen: saved === undefined ? {} : { [group]: saved } });
  // Reflect the opening hash before the UI applies its route.
  const stop = followRailPreferences(store, `#deal-${dealId}`);
  try {
    store.ui({ route: { name: 'deal', dealId } });
    await Promise.resolve();
    expect(store.get().prefs.railOpen[group]).toBe(saved ?? true);
    store.ui({ route: { name: 'home' } });
    store.ui({ route: { name: 'deal', dealId } });
    await Promise.resolve();
    expect(store.get().prefs.railOpen[group]).toBe(true);
    await store.dispatch(EditDeal, { dealId, group: 'pitch' });
    expect(store.get().prefs.railOpen.pitch).toBe(true);
  } finally {
    stop();
  }
});

it('keeps an explicit opening fold learned from a stale revision during auto-expand', async () => {
  const persisted = windowLocal(memFolder(), vi.fn());
  const store = await localWindow(persisted);
  const other = await localWindow(persisted);
  await store.dispatch(CreateDeal, { name: 'Opening deal', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  const { group } = store.get().deals[dealId];
  store.setPrefs({ railOpen: {} });
  expect(resultValue(await windowCatalog(other).dispatch({
    name: 'PatchPreferences', input: { railGroup: group, expanded: false },
  }))).toEqual({ kind: 'action', data: null });
  expect(store.get().prefs.railOpen[group]).toBeUndefined();
  const stop = followRailPreferences(store, `#deal-${dealId}`);
  try {
    store.ui({ route: { name: 'deal', dealId } });
    await Promise.resolve();
    expect(persisted.read('prefs')).toMatchObject({ railOpen: { [group]: false } });
    expect(store.get().prefs.railOpen[group]).toBe(false);
  } finally {
    stop();
  }
});

it('does not auto-expand the rail after the window catalog retires', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const { store } = made;
  const { group } = store.get().deals[dealId];
  store.setPrefs({ railOpen: {} });
  const stop = followRailPreferences(store, '');
  try {
    retireWindowCatalog(store);
    store.ui({ route: { name: 'deal', dealId } });
    await Promise.resolve();
    expect(store.get().prefs.railOpen[group]).toBeUndefined();
  } finally {
    stop();
  }
});

it('retries an internal preference write through the owning window notice', async () => {
  const persisted = windowLocal(memFolder(), vi.fn());
  const store = await localWindow(persisted);
  const update = store.services.local.update!.bind(store.services.local);
  const writes = vi.spyOn(store.services.local, 'update')
    .mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Disk full' }))
    .mockImplementation(update);
  store.setPrefs({ qaOpen: { deal: 'question' } });
  const action = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry')?.action;
  expect(action?.intentId).toBeTruthy();
  expect(action).not.toHaveProperty('run');
  const catalog = windowCatalog(store);
  expect(await catalog.dispatch({ name: 'RunNotice', input: { intentId: action?.intentId } }))
    .toMatchObject({ ok: true });
  expect(persisted.read('prefs')).toMatchObject({ qaOpen: { deal: 'question' } });
  expect(writes).toHaveBeenCalledTimes(2);
});

it('keeps the route observer on cached pagehide and unsubscribes on real pagehide', async () => {
  vi.resetModules();
  const { prepareWindowRuntime } = await import('../../src/app/windowRuntime');
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  const { store } = make();
  prepareWindowRuntime(store, { imports: new MemoryKeptImports() });
  const catalog = windowCatalog(store);
  await catalog.dispatch({ name: 'InitializeWindow', input: {} });
  const subscribe = store.subscribe.bind(store);
  const stops: ReturnType<typeof vi.fn>[] = [];
  vi.spyOn(store, 'subscribe').mockImplementation((listener) => {
    const unsubscribe = subscribe(listener);
    const stop = vi.fn(unsubscribe);
    stops.push(stop);
    return stop;
  });
  await catalog.dispatch({ name: 'StartWindowUnattended', input: {} });
  const stop = stops.at(-1)!;
  await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: true } });
  expect(stop).not.toHaveBeenCalled();
  await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: false } });
  expect(stop).toHaveBeenCalledOnce();
});

it('rejects extra envelope data before a local exit can checkpoint or retire the window', async () => {
  const { bindWindowLifecycle, dispatchWindowClose } = await import('../../src/app/windowLifecycle');
  const { store } = make();
  const noop = async () => {};
  const checkpoint = vi.fn(() => true);
  const pagehide = vi.fn();
  bindWindowLifecycle(store, { initialize: noop, beforeBoot: noop, hidden: vi.fn(), checkpoint, pagehide });
  const catalog = windowCatalog(store);
  const exit = { name: 'PageHideWindow', input: { persisted: false }, scope: 'install' } as const;
  const close = { name: 'FlushWindowClose', input: {}, scope: 'install' } as const;
  expect(await catalog.dispatch(exit)).toMatchObject({ ok: false });
  expect(dispatchWindowClose(store, close)).toMatchObject({ ok: false });
  expect(pagehide).not.toHaveBeenCalled();
  expect(checkpoint).not.toHaveBeenCalled();
});

it.each(['session', 'ready'])('shares a %s probe that arrives first with another probe and Retry', async (stage) => {
  const { store } = make();
  const { services } = store;
  if (stage === 'ready') await store.boot();
  const original = services.session.load.bind(services.session);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const load = vi.spyOn(services.session, 'load').mockImplementation(async (...args) => {
    await held;
    return original(...args);
  });
  const catalog = windowCatalog(store);
  const probe = () => catalog.dispatch({ name: 'ProbeWindow', input: {} });
  const first = probe();
  const second = probe();
  const retry = catalog.dispatch({ name: 'RetryWindowBoot', input: {} });
  release();
  await Promise.all([first, second, retry]);
  expect(load).toHaveBeenCalledOnce();
  expect(store.get().boot.stage).toBe('ready');
});

it('rejects keepOpeningFold on the general preference entry', async () => {
  const { store } = make();
  const catalog = windowCatalog(store);
  const result = await catalog.dispatch({
    name: 'PatchPreferences', input: { railGroup: 'live', expanded: true, keepOpeningFold: true } as never,
  });
  expect(result.ok).toBe(false);
});

it('honors a mounted Retry after a shared session probe is refused', async () => {
  const { store } = make();
  const { deferred } = await import('../desktop/hostLifecycleHarness');
  const held = deferred<void>();
  const { session } = store.services;
  const original = session.load.bind(session);
  const load = vi.spyOn(session, 'load').mockImplementationOnce(async () => {
    await held.promise;
    return fail({ kind: 'rejected', message: 'Sign-in needs a retry' });
  }).mockImplementation(original);
  const catalog = windowCatalog(store);
  const probe = catalog.dispatch({ name: 'ProbeWindow', input: {} });
  const retry = catalog.dispatch({ name: 'RetryWindowBoot', input: {} });
  const duplicate = catalog.dispatch({ name: 'RetryWindowBoot', input: {} });
  held.resolve();
  await Promise.all([probe, retry, duplicate]);
  expect(load.mock.calls).toEqual([[], [{ retry: true }]]);
  expect(store.get().boot.stage).toBe('ready');
});
