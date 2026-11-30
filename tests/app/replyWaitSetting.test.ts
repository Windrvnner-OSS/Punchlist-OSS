// @vitest-environment node
// Editing the control file's reply retry waits changes how long a kept reply waits between tries.
import { expect, it, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { disk, memRepo } from '../adapters/memRepo';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const timings = { ...actual.control.timings, replyRetryFirst: 7_000, replyRetryMax: 90_000 };
  return { ...actual, control: { ...actual.control, timings } };
});

it('starts a kept reply waiting at timings.replyRetryFirst and doubling to timings.replyRetryMax', () => {
  const clock = { now: () => new Date().toISOString() };
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const fs = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };
  const services = { repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), fs, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids: { next: (p: string) => `${p}_1` } };
  const store = new Store(services, []);
  expect(store.replyWait).toEqual({ first: 7_000, max: 90_000 });
});
