// @vitest-environment node
// Check everything is an action: it runs through the one catalog and returns the check's summary as data (#1624).
import { afterEach, describe, expect, it } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, mockFirstPass, type MockOptions } from '../../src/adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import { dealFindings } from '../../src/app/state';
import type { Failure } from '../../src/domain/result';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
const FINDINGS = 150;
const MARKED = 120;

function make(ai: Record<string, unknown> = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...ai } as any,
    docs: mockDocuments(opts),
    fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) },
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, repo, opts };
}

/** A deal that has had its first pass and then carries `FINDINGS` more open findings, as a large data room does. */
async function largeDeal(made: ReturnType<typeof make>) {
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await mockFirstPass(made.repo, dealId, 'Project Proseware', made.opts);
  await made.store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    const input = { dealId, title: `Finding ${i}`, workstream: 'Legal' };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
  }
  return dealId;
}

const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);

afterEach(() => { delete (globalThis as any).__check; });

describe('the check everything action', () => {
  it('is in the catalog as an action that the window does not ask about', () => {
    const found = CATALOG.find((entry) => entry.name === 'CheckEverything');
    expect(found).toBe(CheckEverything);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('returns the check summary as data for a deal with 150 more findings', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const open = dealFindings(made.store.get(), dealId).filter((finding) => finding.status === 'open').length;
    expect(open).toBeGreaterThanOrEqual(FINDINGS);
    (globalThis as any).__check = { mark: MARKED };
    const result = await CheckEverything.run(made.store, { dealId });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ findings: open, toReassess: MARKED, newFindings: 0, items: 0 });
    expect(typeof result.value.at).toBe('string');
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
  });

  it('marks the check deep when asked for the deep one', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const running = CheckEverything.run(made.store, { dealId, deep: true });
    expect(made.store.get().checks[dealId].busy).toBe('deep');
    const result = await running;
    expect(result.ok && result.value.sample).toBeNull();
  });

  it('refuses a second check on the deal while one is running, and starts nothing', async () => {
    let calls = 0;
    const made = make({ checkAll: async () => { calls++; return { ok: true, value: SUMMARY }; } });
    const dealId = await largeDeal(made);
    const first = CheckEverything.run(made.store, { dealId });
    const second = await CheckEverything.run(made.store, { dealId });
    expect(refusal(second)).toEqual({ kind: 'rejected', message: 'A check is already running for this deal' });
    expect((await first).ok).toBe(true);
    expect(calls).toBe(1);
  });

  it('passes a lost connection through unchanged', async () => {
    const lost = { kind: 'unreachable', message: 'The model service cannot be reached' } as const;
    const made = make({ checkAll: async () => ({ ok: false, error: lost }) });
    const dealId = await largeDeal(made);
    expect(refusal(await CheckEverything.run(made.store, { dealId }))).toEqual(lost);
  });

  it('rejects an input that is not a deal id', () => {
    expect(CheckEverything.input.safeParse({}).success).toBe(false);
    expect(CheckEverything.input.safeParse({ dealId: 'd1', deep: 'yes' }).success).toBe(false);
  });
});

const SUMMARY = {
  at: '2026-11-09T16:00:00.000Z', items: 4, findings: 3, toReassess: 1, newFindings: 2, sample: null, offerDeep: false,
};
