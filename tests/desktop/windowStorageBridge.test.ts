// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { windowCatalog } from '../../src/app/windowCatalog';
import { CreateQuestion } from '../../src/app/commands/questions';
import { resultValue } from '../../src/domain/result';
import { localConversations } from '../../src/app/threads';
import { seenSince } from '../../src/app/draftsSeen';
import { AttachmentRecovery } from '../../src/app/attachmentRecovery';
import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, systemClock, ulidIds } from '../../src/adapters/mocks';
import { windowStorage } from '../../src/backend/windowStorage';
import { serve, windowServices } from '../../src/desktop/host';
import { connectWindowLocal } from '../../src/shell/windowLocal';
import { bridgedKeptImports } from '../../src/shell/keptImportsBridge';
import type { BridgeApi } from '../../src/shell/bridge';
import type { LocalChange } from '../../src/ports/localState';
import { memFolder } from '../adapters/memFolder';
import { memRepo } from '../adapters/memRepo';

// These cases check how clients share what is stored, so the folder is kept in memory: on the real disk every write is
// flushed and may wait for a busy file on Windows, which made a stalled runner fail the first case at its 5 s limit.
let folder: ReturnType<typeof memFolder>;
beforeEach(() => { folder = memFolder(); });

function client(storage: ReturnType<typeof windowStorage>, delivery: (event: () => void) => void = (event) => event()) {
  const end = serve(windowServices(storage));
  const watchers = new Set<(change: LocalChange) => void>();
  storage.local.watchChanges((change) => delivery(() => {
    for (const watch of watchers) watch(structuredClone(change));
  }));
  const api: BridgeApi = {
    describe: async () => end.describe(),
    call: async (s, m, args) => structuredClone(await end.call(s, m, structuredClone(args))),
    persist: (s, m, args) => structuredClone(end.persist(s, m, structuredClone(args))),
    on: (s, watch) => {
      if (s === 'local') watchers.add(watch);
      return () => { watchers.delete(watch); };
    },
    pathFor: () => '',
  };
  return api;
}

async function storeFor(api: BridgeApi) {
  const local = await connectWindowLocal(api);
  if (!local.ok) throw new Error(local.error.message);
  const repo = memRepo(systemClock.now);
  const opts = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), session: mockSession(opts),
    fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true, value: 'saved' }) },
    clock: systemClock, ids: ulidIds, sheets: csvCodec, local: local.value,
  });
  await store.boot();
  return store;
}

it('refreshes a stale change without losing another client’s preference', async () => {
  const disk = windowStorage(folder);
  const delayed: (() => void)[] = [];
  const first = await storeFor(client(disk));
  const second = await storeFor(client(disk, (event) => { delayed.push(event); }));
  expect(second.get().prefs.theme).toBe('system');

  first.setPrefs({ theme: 'dark' });
  first.setPrefs({ theme: 'light' });
  second.setPrefs({ landing: 'qa' });
  for (const event of delayed) event();

  expect(first.get().prefs).toMatchObject({ theme: 'light', landing: 'qa' });
  expect(second.get().prefs).toMatchObject({ theme: 'light', landing: 'qa' });
});

it('keeps open questions for different deals even when one client’s watch is delayed', async () => {
  const disk = windowStorage(folder);
  const first = await storeFor(client(disk));
  const second = await storeFor(client(disk, () => {}));
  async function panel(store: Store, name: string) {
    resultValue(await store.dispatch(CreateDeal, { name, folders: [] }));
    const [dealId] = Object.keys(store.get().deals);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Which agreement was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    return { dealId, questionId };
  }
  const a = await panel(first, 'First');
  const b = await panel(second, 'Second');
  const select = (store: Store, input: { dealId: string; questionId: string | null }) =>
    windowCatalog(store).dispatch({ name: 'PatchPreferences', input });
  resultValue(await select(first, a));
  resultValue(await select(second, b));
  expect(disk.local.read('prefs')).toMatchObject({ qaOpen: { [a.dealId]: a.questionId, [b.dealId]: b.questionId } });
  resultValue(await select(first, { ...a, questionId: null }));
  expect(disk.local.read('prefs')).toMatchObject({ qaOpen: { [b.dealId]: b.questionId } });
});

it('shows the committed preference when the disk refuses a write', async () => {
  const disk = windowStorage({
    ...folder,
    write() { throw Object.assign(new Error('No space'), { code: 'ENOSPC' }); },
  });
  const store = await storeFor(client(disk));
  store.setPrefs({ theme: 'dark' });
  expect(store.get().prefs.theme).toBe('system');
  expect(store.get().ui.toasts).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: expect.stringMatching(/preferences/i) }),
  ]));
});

it('keeps other heartbeats when a stale client starts work and another closes', async () => {
  const disk = windowStorage(folder);
  const first = await storeFor(client(disk));
  const second = await storeFor(client(disk, () => {}));
  expect((await first.dispatch(CreateDeal, { name: 'First', folders: [] })).ok).toBe(true);
  expect((await second.dispatch(CreateDeal, { name: 'Second', folders: [] })).ok).toBe(true);
  const firstId = Object.values(first.get().ops).find((op) => op.command === CreateDeal.name)?.window;
  const secondId = Object.values(second.get().ops).find((op) => op.command === CreateDeal.name)?.window;
  expect(Object.keys(disk.local.read('alive') as object)).toEqual([firstId, secondId]);
  first.closing();
  expect(Object.keys(disk.local.read('alive') as object)).toEqual([secondId]);
});

it('does not reopen a stale value whose event arrived while reading the snapshot', async () => {
  const disk = windowStorage(folder);
  const api = client(disk);
  const call = api.call;
  api.call = async (...args) => {
    const old = await call(...args);
    disk.local.write('prefs', { theme: 'light' });
    return old;
  };
  const joined = await connectWindowLocal(api);
  expect(joined.ok && joined.value.read('prefs')).toEqual({ theme: 'light' });
});

it('refuses startup when the snapshot is unavailable', async () => {
  const disk = windowStorage({ ...folder, read() { throw new Error('Temporarily unreadable'); } });
  expect(await connectWindowLocal(client(disk))).toMatchObject({ ok: false });
  expect(disk.local.write('prefs', { theme: 'light' }).ok).toBe(false);
});

function delayedClients(disk: ReturnType<typeof windowStorage>) {
  const pending: (() => void)[] = [];
  const delay = (event: () => void) => { pending.push(event); };
  return {
    first: client(disk, delay),
    second: client(disk, delay),
    deliver() {
      for (const event of pending.splice(0)) event();
    },
  };
}

it('merges kept notices from clients even when their notifications arrive late', async () => {
  const disk = windowStorage(folder);
  const clients = delayedClients(disk);
  const first = await storeFor(clients.first);
  const second = await storeFor(clients.second);
  first.keepNotice({ text: 'A deal copy was kept.', glyph: 'warn' });
  second.keepNotice({ text: 'An unsaved response was recovered.', glyph: 'warn' });
  const firstNotice = first.get().ui.toasts.find((notice) => notice.text === 'A deal copy was kept.');
  expect(firstNotice?.kept).toBe(true);
  expect(first.dismissToast(firstNotice!.id)).toMatchObject({ ok: true });
  clients.deliver();
  const reopened = await storeFor(client(windowStorage(folder)));
  expect(reopened.get().ui.toasts.filter((notice) => notice.kept).map((notice) => notice.text))
    .toEqual(['An unsaved response was recovered.']);
});

it('delivers the recovery warning through the desktop bridge', async () => {
  folder.write('window-local.json', '{"prefs":');
  const api = client(windowStorage(folder));
  expect(await connectWindowLocal(api)).toMatchObject({ ok: true });
  expect(await api.call('local', 'warnings', [])).toMatchObject({
    ok: true, value: [expect.stringContaining('window-local.json.damaged-')],
  });
});

it('keeps unsent draft text from two clients editing different fields', async () => {
  const disk = windowStorage(folder);
  disk.local.write('kept-drafts', { 'test-fields': [['edit', 'Original'], ['delete', 'Delete this']] });
  const clients = delayedClients(disk);
  const first = await connectWindowLocal(clients.first);
  const second = await connectWindowLocal(clients.second);
  if (!first.ok || !second.ok) throw new Error('Local clients did not connect');
  vi.resetModules();
  const firstDrafts = await import('../../src/app/keptText');
  firstDrafts.initializeKeptText(first.value);
  vi.resetModules();
  const secondDrafts = await import('../../src/app/keptText');
  secondDrafts.initializeKeptText(second.value);
  const firstFields = firstDrafts.keptDrafts('test-fields', firstDrafts.isText);
  const secondFields = secondDrafts.keptDrafts('test-fields', secondDrafts.isText);
  firstFields.set('edit', 'Edited by the first window');
  firstFields.delete('delete');
  firstFields.set('q1:response', 'First response');
  secondFields.set('q2:response', 'Second response');
  expect(firstDrafts.flushKeptDrafts()).toBe(true);
  expect(secondDrafts.flushKeptDrafts()).toBe(true);
  clients.deliver();
  expect(windowStorage(folder).local.read('kept-drafts')).toMatchObject({
    'test-fields': [
      ['edit', 'Edited by the first window'], ['q1:response', 'First response'], ['q2:response', 'Second response'],
    ],
  });
});

it('keeps both clients’ messages in the same conversation', async () => {
  const disk = windowStorage(folder);
  const clients = delayedClients(disk);
  const first = await storeFor(clients.first);
  const second = await storeFor(clients.second);
  const message = { role: 'ai', state: 'done', at: systemClock.now() } as const;
  await localConversations(first.services.local).save('home', [
    { ...message, id: 'first', text: 'Facility agreement' },
  ]);
  await localConversations(second.services.local).save('home', [{ ...message, id: 'second', text: 'Insurance cover' }]);
  clients.deliver();
  const reopened = await localConversations(first.services.local).load();
  expect(reopened.ok && reopened.value.home.map(({ id }) => id)).toEqual(['first', 'second']);
});

it('keeps newly seen drafts and retains the earlier first-seen time across clients', async () => {
  const disk = windowStorage(folder);
  const clients = delayedClients(disk);
  const first = await storeFor(clients.first);
  const second = await storeFor(clients.second);
  seenSince(first.services.local, 'deal', ['shared', 'first'], 1000);
  expect(seenSince(second.services.local, 'deal', ['shared', 'second'], 2000).get('shared')).toBe(1000);
  clients.deliver();
  expect(first.services.local.read('draftsSeen:deal')).toEqual({ shared: 1000, first: 1000, second: 2000 });
});

it('keeps the attachment carries queued by two clients', async () => {
  const disk = windowStorage(folder);
  const clients = delayedClients(disk);
  const firstStore = await storeFor(clients.first);
  const first = new AttachmentRecovery(firstStore);
  const second = new AttachmentRecovery(await storeFor(clients.second));
  try {
    const deals = [1, 2, 3, 4].map((index) => `d_01HXXXXXXXXXXXXXXXXV00000${index}`);
    await first.queue(deals[0], deals[1]);
    await second.queue(deals[2], deals[3]);
    clients.deliver();
    expect(firstStore.services.local.read('attachment-carries')).toEqual([
      expect.objectContaining({ original: deals[0], copy: deals[1] }),
      expect.objectContaining({ original: deals[2], copy: deals[3] }),
    ]);
  } finally {
    first.stop();
    second.stop();
  }
});

it('returns a failed result when the local subscription cannot be opened', async () => {
  const api = client(windowStorage(folder));
  api.on = () => { throw new Error('Subscription unavailable'); };
  await expect(connectWindowLocal(api)).resolves.toMatchObject({
    ok: false, error: { kind: 'unreachable', message: expect.stringContaining('Subscription unavailable') },
  });
});

it('preserves the snapshot failure when disconnecting the failed subscription throws', async () => {
  const api = client(windowStorage(folder));
  api.call = async () => { throw new Error('Snapshot unavailable'); };
  const unsubscribe = vi.fn(() => { throw new Error('Unsubscribe unavailable'); });
  api.on = () => unsubscribe;
  await expect(connectWindowLocal(api)).resolves.toMatchObject({
    ok: false, error: { kind: 'unreachable', message: expect.stringContaining('Snapshot unavailable') },
  });
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('warns once per heartbeat failure streak, even when the refusal changes', async () => {
  let refusal = '';
  const disk = windowStorage({
    ...folder,
    write(name, text) {
      if (name === 'window-alive.json' && refusal) throw new Error(refusal);
      folder.write(name, text);
    },
  });
  const store = await storeFor(client(disk));
  const stamp = () => (store as unknown as { stamp(): void }).stamp();
  const warnings = () => store.get().ui.toasts.filter((notice) => notice.text.includes('heartbeat'));
  refusal = 'Storage unavailable';
  stamp();
  const [first] = warnings();
  refusal = 'Access denied';
  stamp();
  expect(warnings()).toEqual([first]);
  store.dismissToast(first.id);
  stamp();
  expect(warnings()).toEqual([]);
  refusal = '';
  stamp();
  refusal = 'Storage unavailable';
  stamp();
  expect(warnings()).toHaveLength(1);
  expect(warnings()[0].id).not.toBe(first.id);
});

it('delivers a recovery warning immediately when a write discovers a missing import part', () => {
  const warning = vi.fn();
  const imports = bridgedKeptImports(client(windowStorage(folder)), warning);
  const first = { key: 'qa:deal', part: 'choices', value: { sheet: 'Log' } };
  expect(imports.write([first])).toBe(true);
  expect(warning).not.toHaveBeenCalled();
  const [part] = JSON.parse(folder.read('window-imports.data') ?? '[]') as string[];
  folder.remove(part);
  expect(imports.write([{ ...first, value: { sheet: 'Later' } }])).toBe(true);
  expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('window-imports.data.damaged-'));
});
