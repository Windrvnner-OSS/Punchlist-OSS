import { expect, it } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { Store } from '../../src/app/store';
import { fail } from '../../src/domain/result';
import type { Session } from '../../src/ports';
import { gate } from '../fixtures/gate';
import { disk, memRepo } from '../adapters/memRepo';
import { ids } from './dealKit';

it('a probe and Retry that wait on the same sign-in start the app once', async () => {
  const real = mockSession({ latency: [0, 0] });
  const checking = gate<void>();
  const finish = gate<void>();
  let loads = 0;
  const session: Session = { load: async () => {
    loads++;
    if (loads === 1) return fail({ kind: 'unreachable', message: 'away' });
    checking.resolve();
    await finish.promise;
    return real.load();
  } };
  let watches = 0;
  const local = Object.assign(new MemoryLocal(), {
    watch: () => {
      watches++;
      return () => {};
    },
  });
  let tick = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 10, 10, 16, 0, 0, tick++)).toISOString() };
  const repo = memRepo(clock.now, { ...disk(), label: 'PC A' });
  const store = new Store({
    repo,
    ai: mockAi({ latency: [0, 0] }, repo),
    docs: mockDocuments({ latency: [0, 0] }),
    fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true, value: 'saved' }) },
    sheets: csvCodec,
    session,
    local,
    clock,
    ids,
  });
  await store.boot();
  expect(store.get().net.down).toBe(true);
  const stages = [store.get().boot.stage];
  const off = store.subscribe((state) => {
    if (stages.at(-1) !== state.boot.stage) stages.push(state.boot.stage);
  });
  const probe = store.probeOnce();
  await checking.promise;
  const retry = store.retryBoot();
  finish.resolve();
  await Promise.all([probe, retry]);
  off();
  expect(loads).toBe(2); // The offline read and one shared recovery read.
  expect(store.get().boot.stage).toBe('ready');
  expect(watches).toBe(2); // The store's and the conversations' listeners, once each.
  expect(stages).toEqual(['session', 'deals', 'journal', 'ready']);
});
