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
// The connection card and the dot on the avatar: what each row says, and when the dot shows.
import { describe, it, expect, vi } from 'vitest';
import { connection, clockTime, DOT_WAITING_MS, DOT_ONEDRIVE_MS, DOT_QUIET_MS, NOTICE_ONEDRIVE_MS } from '../../src/app/connection';
import type { SyncState } from '../../src/ports';

const NOW = Date.parse('2026-11-15T15:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const sync = (o: Partial<SyncState> = {}): SyncState => ({ self: { id: 'pc1', label: 'PC A' }, peers: [], waiting: [], ...o });
const wait = (since: string, label: string | null = 'PC B') => ({ pc: 'pc2', label, from: ['Laptop'], changes: 2, since, deals: ['d1'] });
const at = (o: Partial<SyncState> = {}, { online = true, model = false } = {}) => connection({ sync: sync(o), net: { down: false, model } }, online, NOW);
const said = (c: ReturnType<typeof connection>) => Object.fromEntries(c.rows.map((r) => [r.name, [r.tone, ...r.lines]]));

describe('the connection card', () => {
  it('says nothing is wrong when everything is connected and nothing waits', () => {
    const c = at(); expect(c.wrong).toBe(false); expect(c.dot).toBe(false);
    expect(said(c)).toEqual({ Network: ['good', 'Connected'], OneDrive: ['good', 'In sync'], Intelligence: ['good', 'Connected'], Sync: ['good', 'Up to date'] });
  });

  it('names the PC waited for and who made the held changes; a PC with nothing arrived yet is another PC', () => {
    expect(said(at({ waiting: [wait(ago(60_000))] })).Sync).toEqual(['med', 'Waiting for PC B', '2 changes from Laptop']);
    expect(said(at({ waiting: [{ ...wait(ago(0), null), changes: 1, from: ['Laptop', 'PC B'] }] })).Sync).toEqual(['med', 'Waiting for another PC', '1 change from Laptop and PC B']);
  });

  it('OneDrive out of touch says since when; sync waits for OneDrive, and still names what waits', () => {
    const c = at({ outOfTouchSince: ago(10 * 60_000), waiting: [wait(ago(60_000))] });
    expect(said(c).OneDrive).toEqual(['high', 'Not syncing', `Since ${clockTime(ago(10 * 60_000), NOW)}`]); expect(said(c).Sync).toEqual(['med', 'Waiting for OneDrive', 'Waiting for PC B', '2 changes from Laptop']);
    expect(clockTime(ago(24 * 60 * 60_000), NOW)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M$/);   // another day: with its date, in this PC's time zone
  });

  it('offline and the model service out of reach are said in their rows', () => {
    expect(said(at({}, { online: false }))).toMatchObject({ Network: ['high', 'Offline'], OneDrive: ['med', 'Waiting for the network'], Sync: ['med', 'Waiting for the network'] });
    expect(said(at({}, { model: true })).Intelligence).toEqual(['high', 'Can’t be reached']);
  });
});

describe('the dot on the avatar', () => {
  it('shows once changes have waited 5 minutes, or OneDrive has been out 2 minutes', () => {
    expect(at({ waiting: [wait(ago(DOT_WAITING_MS - 1000))] }).dot).toBe(false); expect(at({ waiting: [wait(ago(DOT_WAITING_MS))] }).dot).toBe(true);
    expect(at({ outOfTouchSince: ago(DOT_ONEDRIVE_MS - 1000) }).dot).toBe(false); expect(at({ outOfTouchSince: ago(DOT_ONEDRIVE_MS) }).dot).toBe(true);
  });
  it('never shows while the network is down, nor for the model service alone', () => {
    expect(at({ waiting: [wait(ago(DOT_WAITING_MS))] }, { online: false }).dot).toBe(false);
    expect(at({}, { model: true }).dot).toBe(false);
  });
  it('goes quiet after a day, while the card still says it', () => {
    const c = at({ waiting: [wait(ago(DOT_QUIET_MS))] }); expect(c.dot).toBe(false); expect(c.wrong).toBe(true);
    expect(at({ waiting: [wait(ago(DOT_QUIET_MS)), { ...wait(ago(DOT_WAITING_MS)), pc: 'pc3' }] }).dot).toBe(true);   // a newer wait still marks it
    expect(at({ outOfTouchSince: ago(2 * DOT_QUIET_MS) }).dot).toBe(true); expect(at({ outOfTouchSince: ago(2 * DOT_QUIET_MS) }).notice).not.toBeNull();   // this PC's own OneDrive never goes quiet
  });
});

describe('the OneDrive notice', () => {
  it('is due once OneDrive has been out 15 minutes, never while offline, and names since when', () => {
    expect(at({ outOfTouchSince: ago(NOTICE_ONEDRIVE_MS - 1000) }).notice).toBeNull();
    expect(at({ outOfTouchSince: ago(NOTICE_ONEDRIVE_MS) }).notice).toBe(`OneDrive hasn’t synced since ${clockTime(ago(NOTICE_ONEDRIVE_MS), NOW)}`);
    expect(at({ outOfTouchSince: ago(NOTICE_ONEDRIVE_MS) }, { online: false }).notice).toBeNull();
  });
});

describe('the Intelligence row’s source', () => {
  it('follows the calls that go to the model service, not the read-only ones, and an older answer never overwrites a newer one', async () => {
    const { Store } = await import('../../src/app/store'); const { memRepo } = await import('../adapters/memRepo');
    const { mockAi, mockDocuments, mockSession } = await import('../../src/adapters/mocks'); const { MemoryLocal } = await import('../../src/adapters/local'); const { csvCodec } = await import('../../src/adapters/spreadsheet');
    const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo();
    let release: (v: unknown) => void = () => {}; const slow = new Promise((r) => { release = r; });
    const down = { ok: false as const, error: { kind: 'unreachable' as const, message: 'Intelligence could not be reached.' } };
    const ai = { ...mockAi(opts, repo), dealBrief: async () => down, gaps: () => slow as any, progress: async () => ({ ok: true as const, value: {} as any }) };
    const store = new Store({
      repo,
      ai,
      docs: mockDocuments(opts),
      fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) },
      sheets: csvCodec,
      session: mockSession(opts),
      local: new MemoryLocal(),
      clock: { now: () => new Date().toISOString() },
      ids: { next: (p: string) => `${p}_x` },
    });
    const gaps = store.services.ai.gaps('d1');                                                       // asked first, answered last
    await store.services.ai.dealBrief('d1'); expect(store.get().net.model).toBe(true);
    await store.services.ai.progress!('d1'); expect(store.get().net.model).toBe(true);               // read-only: says nothing
    release({ ok: true, value: [] }); await gaps; await Promise.resolve();
    expect(store.get().net.model).toBe(true);                                                         // older than the failure: not taken
    await store.services.ai.dealBrief('d1').then(() => undefined); ai.dealBrief = async () => ({ ok: true as const, value: { paragraphs: [] } }) as any;
    await store.services.ai.dealBrief('d1'); expect(store.get().net.model).toBe(false);              // a later call that reaches it clears it
  });

  it('hears an unreachable service from checklist import and the deal memo (#1067)', async () => {
    const { Store } = await import('../../src/app/store'); const { memRepo } = await import('../adapters/memRepo');
    const { mockAi, mockDocuments, mockSession } = await import('../../src/adapters/mocks');
    const { MemoryLocal } = await import('../../src/adapters/local');
    const { csvCodec } = await import('../../src/adapters/spreadsheet');
    const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo();
    const error = { kind: 'unreachable' as const, message: 'Intelligence could not be reached.' };
    const down = { ok: false as const, error };
    const reached = { ok: true as const, value: { paragraphs: [] } };
    const ai = {
      ...mockAi(opts, repo), readList: async () => down, memo: async () => down, dealBrief: async () => reached,
    };
    const fs = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };
    const services = {
      repo, ai, docs: mockDocuments(opts), fs, sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(),
      clock: { now: () => new Date().toISOString() }, ids: { next: (p: string) => `${p}_x` },
    };
    const store = new Store(services);
    await store.services.ai.readList!({ lines: ['Item'] }); expect(store.get().net.model).toBe(true);
    await store.services.ai.dealBrief('d1'); expect(store.get().net.model).toBe(false);
    await store.services.ai.memo!('d1'); expect(store.get().net.model).toBe(true);
  });
});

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
  const notice = store['noticeIntents'].create('Reload', run);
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
  const switching = replaceWindowFolder(store, async () => { await reply.promise; return ok(undefined); });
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

it.each(['session', 'deals', 'journal', 'repair'] as const)(
  'mounted Boot Retry resumes %s once while duplicate signals wait',
  async (stage) => {
    const { make, ids } = await import('./dealKit');
    const { deferred } = await import('../desktop/hostLifecycleHarness');
    const { windowCatalog } = await import('../../src/app/windowCatalog');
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
    const hold = async () => { held.resolve(); await gate.promise; };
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
  expect(action?.run).toBeUndefined();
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
  const { followDealRoute } = await import('../../src/shell/dealRoute');
  const { store } = make();
  prepareWindowRuntime(store, { imports: new MemoryKeptImports() });
  const catalog = windowCatalog(store);
  await catalog.dispatch({ name: 'InitializeWindow', input: {} });
  const subscribe = store.subscribe.bind(store);
  const stop = vi.fn();
  vi.spyOn(store, 'subscribe').mockImplementationOnce((listener) => {
    const unsubscribe = subscribe(listener);
    return () => {
      stop();
      unsubscribe();
    };
  });
  followDealRoute(store);
  await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: true } });
  expect(stop).not.toHaveBeenCalled();
  await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: false } });
  expect(stop).toHaveBeenCalledOnce();
});
