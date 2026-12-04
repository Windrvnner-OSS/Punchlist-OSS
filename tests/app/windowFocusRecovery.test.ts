// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { composeBackend, type Backend } from '../../src/backend/compose';
import { watchWindow } from '../../src/shell/windowRuntime';
import { windowCatalog } from '../../src/app/windowCatalog';
import { hostServices } from '../../src/host/runtime';
import { ulidIds } from '../../src/adapters/mocks';
import { Store } from '../../src/app/store';
import { CreateDeal, DeleteDeal } from '../../src/app/commands/deals';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowLocal } from '../../src/backend/windowLocal';
import { fail, resultValue, type Result } from '../../src/domain/result';
import { Finding } from '../../src/domain/model';
import { remap } from '../../src/domain/recovered';
import type { Loaded, Transaction } from '../../src/ports';
import { seedCatalogPortfolio } from '../desktop/dispatchCatalogFixture';
import { base, deferred, fakeTime, fixture } from '../desktop/hostLifecycleHarness';
import { exchange } from '../fixtures/portfolioConflicts';

function mount(backend: Backend, options: ReturnType<typeof fixture>) {
  const local = windowLocal(nodeFolder(options.install.windowPath), () => undefined);
  const time = fakeTime(base);
  const store = new Store({ ...hostServices(backend), local }, undefined, { time });
  return { store, time };
}

function refuseCopyHeader(repo: Backend['repo']) {
  // Recovery commits its record and header transactions internally, below the public transaction queue.
  const storage = repo as unknown as { commit(tx: Transaction): Promise<Result<unknown>> };
  const commit = storage.commit.bind(storage);
  const refused = vi.fn();
  vi.spyOn(storage, 'commit').mockImplementation(async (tx) => {
    if (!refused.mock.calls.length && tx.writes.some(({ kind, data }) =>
      kind === 'deal' && (data as { name: string }).name.endsWith(' (recovered)'))) {
      refused();
      return fail({ kind: 'failed', message: 'Copy header temporarily refused' });
    }
    return commit(tx);
  });
  return refused;
}

function recordVersions(record: Loaded, ids: ReadonlyMap<string, string>) {
  const versions = record.conflict ?? [{ data: record.envelope.data, deleted: false }];
  return versions.map(({ data, deleted }) => {
    if (deleted) return 'deleted';
    const { rev: _rev, ...fields } = remap(data as Record<string, unknown>, ids);
    return fields;
  });
}

async function deleteOnPeer(office: ReturnType<typeof fixture>, dealId: string) {
  const peer = fixture();
  exchange(office.folder, peer.folder);
  const backend = composeBackend(peer.backendOptions(peer.folder));
  const { store } = mount(backend, peer);
  try {
    await store.boot();
    const typedName = store.get().deals[dealId].name;
    resultValue(await store.dispatch(DeleteDeal, { dealId, typedName }));
    return peer.folder;
  } finally {
    store.dispose();
    await backend.close();
  }
}


async function seedRecoveryExtras(store: Store, backend: Backend, dealId: string) {
  resultValue(await store.dispatch(CreateDeal, { name: 'Untouched', folders: [] }));
  const untouched = Object.values(store.get().deals).find((deal) => deal.id !== dealId)!;
  const at = new Date(base).toISOString();
  const marker = Finding.parse({
    id: ulidIds.next('f'), dealId, title: 'Unresolved finding delete', origin: 'human', workstream: 'Finance',
    raisedAt: at, createdAt: at, updatedAt: at, rev: 1,
  });
  resultValue(await backend.repo.transaction({
    writes: [{ kind: 'finding', id: marker.id, data: marker, expectedRev: null, deletedAlongside: true }],
    index: { dealId, add: [{ kind: 'finding', id: marker.id }] },
  }));
  return { untouched, marker };
}

async function keepChangedQuestion(repo: Backend['repo'], dealId: string, questionId: string) {
  const row = resultValue(await repo.get('question', questionId))!;
  const later = {
    ...(row.envelope.data as object), response: 'Question edited after the other PC deleted the deal.',
  };
  resultValue(await repo.transaction({
    writes: [{ kind: 'question', id: questionId, data: later, expectedRev: row.rev }],
  }));
  const original = resultValue(await repo.list('question', dealId));
  expect(original).toHaveLength(2376);
  expect(original.filter((question) => question.conflict)).toHaveLength(101);
  return original;
}

function mountFocusEvents(store: Store) {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  vi.stubGlobal('document', new EventTarget());
  const catalog = windowCatalog(store);
  const dispatch = vi.spyOn(catalog, 'dispatch');
  const stop = watchWindow(catalog);
  return {
    focus() {
      dispatch.mockClear();
      target.dispatchEvent(new Event('focus'));
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ name: 'FocusWindow', input: {} });
      return dispatch.mock.results[0].value;
    },
    stop() {
      stop();
      dispatch.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

it('admits overlapping focus while a real portfolio copy is held and retries its refused header', async () => {
  const office = fixture();
  const { dealId, questionId } = await seedCatalogPortfolio(office);
  const backend = composeBackend(office.backendOptions(office.folder));
  const { store, time } = mount(backend, office);
  const recovered = deferred<void>();
  let extras: Awaited<ReturnType<typeof seedRecoveryExtras>>;
  const release = deferred<void>();
  const enter = deferred<void>();
  let events: ReturnType<typeof mountFocusEvents> | undefined;
  try {
    const { repo } = backend;
    await store.boot();
    await store.refreshSync();
    extras = await seedRecoveryExtras(store, backend, dealId);
    const peer = await deleteOnPeer(office, dealId);
    const original = await keepChangedQuestion(repo, dealId, questionId);
    store.ui({ route: { name: 'qa', dealId } });
    const navigate = vi.fn();
    store.onNavigate(navigate);
    const refuse = refuseCopyHeader(repo);
    const actual = repo.recover!.bind(repo);
    const recover = vi.spyOn(repo, 'recover').mockImplementationOnce(async (...args) => {
      enter.resolve();
      await release.promise;
      const result = await actual(...args);
      recovered.resolve();
      return result;
    });
    const sync = vi.spyOn(repo, 'sync');
    events = mountFocusEvents(store);
    exchange(peer, office.folder);
    expect(await events.focus()).toMatchObject({ ok: true });
    await enter.promise;
    expect(await events.focus()).toMatchObject({ ok: true });
    expect(sync.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(recover).toHaveBeenCalledOnce();
    release.resolve();
    await recovered.promise;
    await vi.waitFor(() => expect(store.get().ui.toasts.some(({ text }) => text.includes('trying again'))).toBe(true));
    expect(refuse).toHaveBeenCalledOnce();
    time.advance(30_000);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce(), { timeout: 5000 });
    const copy = Object.values(store.get().deals).find((deal) => deal.id !== extras.untouched.id)!;
    expect(navigate).toHaveBeenCalledWith(`qa-${copy.id}`);
    await assertRecoveredCopy(backend, store, original, dealId, copy.id, extras);
  } finally {
    events?.stop();
    release.resolve();
    store.dispose();
    await backend.close();
  }
  await assertReopened(office, dealId, extras);
}, 25_000);

async function assertRecoveredCopy(
  backend: Backend, store: Store, original: Loaded[], dealId: string, copy: string,
  extras: Awaited<ReturnType<typeof seedRecoveryExtras>>,
) {
  expect(store.get().deals[extras.untouched.id]).toEqual(extras.untouched);
  expect(Object.values(store.get().deals)).toHaveLength(2);
  const findings = resultValue(await backend.repo.list('finding', copy));
  expect(findings).toHaveLength(121);
  const marked = findings.find(({ envelope }) => (envelope.data as Finding).title === extras.marker.title)!;
  expect(marked.id).not.toBe(extras.marker.id);
  expect(marked.conflict).toEqual(expect.arrayContaining([expect.objectContaining({ deleted: true })]));
  expect(resultValue(await backend.repo.get('tombstone', dealId))).toBeTruthy();
  const kept = resultValue(await backend.repo.list('question', copy));
  expect(kept).toHaveLength(2376);
  expect(kept.filter((question) => question.conflict)).toHaveLength(101);
  const number = (row: Loaded) => (row.envelope.data as { n: number }).n;
  const keptByNumber = new Map(kept.map((question) => [number(question), question]));
  const ids = new Map(original.map((row) => [row.id, keptByNumber.get(number(row))!.id]));
  ids.set(dealId, copy);
  const oldIds = new Set(original.map(({ id }) => id));
  expect(kept.every((record) => !oldIds.has(record.id))).toBe(true);
  for (const row of original) {
    const versions = recordVersions(keptByNumber.get(number(row))!, new Map());
    expect(versions).toEqual(expect.arrayContaining(recordVersions(row, ids)));
    expect(versions).toHaveLength(row.conflict?.length ?? 1);
  }
  await vi.waitFor(() => expect(store.get().ui.toasts.filter(({ text }) => text.includes('a copy is kept here')))
    .toHaveLength(1));
}

async function assertReopened(
  office: ReturnType<typeof fixture>, dealId: string, extras: Awaited<ReturnType<typeof seedRecoveryExtras>>,
) {
  const backend = composeBackend(office.backendOptions(office.folder));
  const { store } = mount(backend, office);
  try {
    await store.boot();
    expect(Object.values(store.get().deals)).toHaveLength(2);
    expect(store.get().deals[extras.untouched.id]).toEqual(extras.untouched);
    expect(resultValue(await backend.repo.get('deal', dealId))).toBeNull();
    expect(resultValue(await backend.repo.get('tombstone', dealId))).toBeTruthy();
    expect(store.get().ui.toasts.filter(({ text }) => text.includes('a copy is kept here'))).toHaveLength(1);
  } finally {
    store.dispose();
    await backend.close();
  }
}
