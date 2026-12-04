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
