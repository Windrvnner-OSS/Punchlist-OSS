// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { keepOpenQuestion } from '../../src/app/qaView';
import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, systemClock, ulidIds } from '../../src/adapters/mocks';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowStorage } from '../../src/backend/windowStorage';
import { serve, windowServices } from '../../src/desktop/host';
import { connectWindowLocal } from '../../src/shell/windowLocal';
import type { BridgeApi } from '../../src/shell/bridge';
import type { LocalChange } from '../../src/ports/localState';
import { memRepo } from '../adapters/memRepo';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-clients-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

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

it('refreshes a stale change without losing another client’s preference or dismissed suggestion', async () => {
  const disk = windowStorage(nodeFolder(root));
  const delayed: (() => void)[] = [];
  const first = await storeFor(client(disk));
  const second = await storeFor(client(disk, (event) => { delayed.push(event); }));
  expect(second.get().prefs.theme).toBe('system');

  first.setPrefs({ theme: 'dark' });
  first.setPrefs({ theme: 'light' });
  second.setPrefs({ landing: 'qa' });
  first.putAway('m_first', 'q_first');
  second.putAway('m_second', 'q_second');
  for (const event of delayed) event();

  expect(first.get().prefs).toMatchObject({ theme: 'light', landing: 'qa' });
  expect(second.get().prefs).toMatchObject({ theme: 'light', landing: 'qa' });
  expect(disk.local.read('notThese')).toEqual(['m_first|q_first', 'm_second|q_second']);
  expect(second.get().ui.notThese).toEqual(['m_first|q_first', 'm_second|q_second']);
});

it('keeps open questions for different deals even when one client’s watch is delayed', async () => {
  const disk = windowStorage(nodeFolder(root));
  const first = await storeFor(client(disk));
  const second = await storeFor(client(disk, () => {}));
  keepOpenQuestion(first, 'first', 'q_first');
  keepOpenQuestion(second, 'second', 'q_second');
  expect(disk.local.read('prefs')).toMatchObject({ qaOpen: { first: 'q_first', second: 'q_second' } });
  keepOpenQuestion(first, 'first', null);
  expect(disk.local.read('prefs')).toMatchObject({ qaOpen: { second: 'q_second' } });
});

it('shows the committed preference and dismissed choices when the disk refuses a write', async () => {
  const disk = windowStorage({
    ...nodeFolder(root),
    write() { throw Object.assign(new Error('No space'), { code: 'ENOSPC' }); },
  });
  const store = await storeFor(client(disk));
  store.setPrefs({ theme: 'dark' });
  store.putAway('message', 'question');
  expect(store.get().prefs.theme).toBe('system');
  expect(store.get().ui.notThese).toEqual([]);
  expect(store.get().ui.toasts).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: expect.stringMatching(/preferences/i) }),
    expect.objectContaining({ text: expect.stringContaining('question') }),
  ]));
});

it('keeps other heartbeats when a stale client starts work and another closes', async () => {
  const disk = windowStorage(nodeFolder(root));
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
  const disk = windowStorage(nodeFolder(root));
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
  const disk = windowStorage({ ...nodeFolder(root), read() { throw new Error('Temporarily unreadable'); } });
  expect(await connectWindowLocal(client(disk))).toMatchObject({ ok: false });
  expect(disk.local.write('prefs', { theme: 'light' }).ok).toBe(false);
});
