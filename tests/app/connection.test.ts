import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';

vi.setConfig(processDeadlines('testTimeout'));

describe('model service reachability', () => {
  it('follows the calls that go to the model service, not the read-only ones, and an older answer never overwrites a newer one', async () => {
    const { Store } = await import('../../src/app/store'); const { memRepo } = await import('../adapters/memRepo');
    const { mockAi, mockDocuments, mockSession } = await import('../adapters/mocks');
    const { MemoryLocal } = await import('../adapters/local');
    const { csvCodec } = await import('../../src/adapters/spreadsheet');
    const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo();
    let release: (v: unknown) => void = () => {}; const slow = new Promise((r) => { release = r; });
    const down = { ok: false as const, error: { kind: 'unreachable' as const, message: 'Intelligence could not be reached.' } };
    const ai = { ...mockAi(opts, repo), dealBrief: async () => down, gaps: () => slow as any, progress: async () => ({ ok: true as const, value: {} as any }) };
    const store = new Store({
      repo,
      ai,
      docs: mockDocuments(opts),
      fs: {},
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
    const { mockAi, mockDocuments, mockSession } = await import('../adapters/mocks');
    const { MemoryLocal } = await import('../adapters/local');
    const { csvCodec } = await import('../../src/adapters/spreadsheet');
    const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo();
    const error = { kind: 'unreachable' as const, message: 'Intelligence could not be reached.' };
    const down = { ok: false as const, error };
    const reached = { ok: true as const, value: { paragraphs: [] } };
    const ai = {
      ...mockAi(opts, repo), readList: async () => down, memo: async () => down, dealBrief: async () => reached,
    };
    const fs = {};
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
