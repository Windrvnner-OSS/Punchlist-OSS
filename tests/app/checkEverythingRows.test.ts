// @vitest-environment node
// #2186: CheckEverything (a whole check) carries every item's standing, also when the check is stopped part-way.
import { describe, expect, it } from 'vitest';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, mockFirstPass, type MockOptions } from '../adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import { fail } from '../../src/domain/result';
import type { CheckSummary } from '../../src/ports';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
const SUMMARY = {
  at: '2026-11-09T16:00:00.000Z', checklistItems: 4, itemsInRound: 4, findingsInRound: 0,
  toReassess: 0, newFindings: 0, sample: null, offerDeep: false,
} as CheckSummary;

async function deal() {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({ repo, ai: mockAi(opts, repo) as any, docs: mockDocuments(opts), fs: {}, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(store.get().deals)[0].id;
  await mockFirstPass(repo, dealId, opts);
  await store.loadDeal(dealId);
  return { store, dealId };
}

describe('#2186 per-item rows on a whole check', () => {
  it('a finished whole check returns every item with its standing (PR #2207)', async () => {
    const { store, dealId } = await deal();
    store.services.ai.checkAll = async () => ({ ok: true, value: SUMMARY });
    const total = (await store.services.ai.checklist!(dealId) as any).value.length;
    const result = await CheckEverything.run(store, { dealId });
    expect(total).toBeGreaterThan(0);
    expect(result.ok && (result.value as any).standing).toHaveLength(total);
  });

  it('a whole check stopped part-way still carries its per-item rows and counters', async () => {
    const { store, dealId } = await deal();
    store.services.ai.checkAll = async () => fail({ kind: 'failed', reason: 'stopped', message: 'The check stopped' });
    const total = (await store.services.ai.checklist!(dealId) as any).value.length;
    const result = await CheckEverything.run(store, { dealId });
    expect(result.ok).toBe(false);
    const error = result.ok ? undefined : result.error;
    expect(error).toMatchObject({ kind: 'failed', reason: 'stopped', message: 'The check stopped' });
    expect(error?.kind === 'failed' ? error.standing : undefined).toHaveLength(total);
  });
});
