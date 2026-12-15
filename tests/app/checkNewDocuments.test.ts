// @vitest-environment node
// `check new` is the first pass as a public command: it follows new and changed documents through to settled items and
// findings without re-judging the whole checklist (#1739).
import { describe, expect, it } from 'vitest';
import { CHECK_RUNNING, CheckEverything } from '../../src/app/actions/checkEverything';
import { CheckNewDocuments } from '../../src/app/actions/checkNewDocuments';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { ok } from '../../src/domain/result';
import type { CheckSummary, FirstPassSummary } from '../../src/ports';
import { gate } from '../fixtures/gate';
import { memRepo } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';

const clock = { now: () => '2026-12-14T12:00:00.000Z' };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };

const PASS: FirstPassSummary = {
  written: ['finding-1'], gaps: [{ id: 'item-2', title: 'Board minutes' }],
  unsettled: ['item-3'], marked: ['finding-9'],
};
const SUMMARY: CheckSummary = {
  at: '2026-12-14T12:00:00.000Z', checklistItems: 1, itemsInRound: 1, findingsInRound: 0,
  toReassess: 0, newFindings: 0, sample: null, offerDeep: false,
};

async function dealWith(ai: Record<string, unknown>) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo, ai: { ...mockAi(opts, repo), ...ai } as never, docs: mockDocuments(opts), fs: {}, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  return { store, dealId: Object.values(store.get().deals)[0].id };
}

describe('check new', () => {
  it('hands back what the first pass wrote, found open and could not settle', async () => {
    const asked: string[] = [];
    const { store, dealId } = await dealWith({ firstPass: async (id: string) => { asked.push(id); return ok(PASS); } });
    const result = await CheckNewDocuments.run(store, { dealId });
    expect(result).toEqual(ok(PASS));
    expect(asked).toEqual([dealId]);
  });

  it('is refused while a check of everything runs on the deal', async () => {
    const held = gate<void>();
    const { store, dealId } = await dealWith({
      firstPass: async () => ok(PASS),
      checkAll: async () => { await held.promise; return ok(SUMMARY); },
    });
    const check = CheckEverything.run(store, { dealId });
    const refused = await CheckNewDocuments.run(store, { dealId });
    held.resolve();
    await check;
    expect(refused).toMatchObject({ ok: false, error: { reason: 'busy', message: CHECK_RUNNING } });
  });

  it('is refused while another check new runs on the deal', async () => {
    const held = gate<void>();
    const { store, dealId } = await dealWith({ firstPass: async () => { await held.promise; return ok(PASS); } });
    const first = CheckNewDocuments.run(store, { dealId });
    const second = await CheckNewDocuments.run(store, { dealId });
    held.resolve();
    expect(await first).toEqual(ok(PASS));
    expect(second).toMatchObject({ ok: false, error: { reason: 'busy', message: CHECK_RUNNING } });
  });

  it('says so when the service cannot check', async () => {
    const { store, dealId } = await dealWith({ firstPass: undefined });
    const result = await CheckNewDocuments.run(store, { dealId });
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'unavailable' } });
  });

  it('names an unknown deal', async () => {
    const { store } = await dealWith({ firstPass: async () => ok(PASS) });
    const result = await CheckNewDocuments.run(store, { dealId: 'd_missing' });
    expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  });
});
