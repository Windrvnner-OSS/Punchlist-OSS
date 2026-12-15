// @vitest-environment node
// Paying what a deal owes after indexing: the lookup, then the first check (#1739).
import { describe, expect, it, vi } from 'vitest';
import { confirmQuiet, editRecord, readRecord } from '../../src/app/autoRun';
import { autoRunTick, watchAutoRun } from '../../src/app/autoRunTick';
import { CreateDeal } from '../../src/app/commands/deals';
import { control } from '../../src/control';
import { fail, ok, type Failure, type Result } from '../../src/domain/result';
import type { ChecklistRow, FirstPassSummary, KeyInformationResult } from '../../src/ports';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { make } from './dealKit';
import { whenIndexed } from './indexingTestCompletion';

const READ: KeyInformationResult = { sent: 3, parties: [], details: 'x' };
const PASS: FirstPassSummary = { written: [], gaps: [], unsettled: [], marked: [] };
const ONE_DOCUMENT = { docId: 'doc_1', name: 'a.pdf', folder: '' };
const ROW = { id: 'i_1', text: 'A listed item' } as unknown as ChecklistRow;

type Script = {
  lookup?: () => Promise<Result<KeyInformationResult>>;
  pass?: () => Promise<Result<FirstPassSummary>>;
  rows?: () => ChecklistRow[];
  list?: () => unknown[];
};

async function owingDeal(script: Script = {}, owed: 'now' | 'quiet' = 'now') {
  const calls: string[] = [];
  const keyInformation = async () => { calls.push('lookup'); return (script.lookup ?? (async () => ok(READ)))(); };
  const firstPass = async () => { calls.push('pass'); return (script.pass ?? (async () => ok(PASS)))(); };
  const checklist = async () => ok((script.rows ?? (() => [ROW]))());
  const made = make({
    ai: { keyInformation, firstPass, checklist },
    docs: { list: async () => ok((script.list ?? (() => [ONE_DOCUMENT]))()) as never },
  });
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [{ path: 'C:\\Deals\\P', label: 'R', files: 3, size: '1 MB' }] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await IndexDeal.run(made.store, { dealId });
  await whenIndexed(made.store, dealId);
  editRecord(made.store, dealId, (record) => ({ ...record, owed, attempts: 0 }));
  return { ...made, dealId, calls, record: () => readRecord(made.store, dealId) };
}

const failed = (failure: Failure) => async () => fail<never>(failure);

describe('paying the follow-up', () => {
  it('looks up, then checks, and owes nothing afterwards', async () => {
    const d = await owingDeal();
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
    expect(d.record()).toMatchObject({ owed: false, attempts: 0 });
  });

  it('pays nothing for a record that only waits for a quiet poll', async () => {
    const d = await owingDeal({}, 'quiet');
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual([]);
    expect(d.record().owed).toBe('quiet');
  });

  it('never starts the check after a lookup that failed, and keeps the exact error', async () => {
    const d = await owingDeal({ lookup: failed({ kind: 'failed', message: 'the model said no' }) });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup']);
    expect(d.record()).toMatchObject({ owed: 'now', attempts: 1, lastError: expect.stringContaining('the model said no') });
  });

  it('does not look up again once the lookup is settled', async () => {
    const d = await owingDeal();
    await autoRunTick(d.store, d.dealId);
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: 'now' }));
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass', 'pass']);
  });

  it('does not check after a lookup that read no documents from a room that has them, and rests', async () => {
    const d = await owingDeal({ lookup: async () => ok({ sent: 0, parties: [], details: '' }) });
    for (let i = 0; i < control.limits.aiRetries + 3; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls.filter((call) => call === 'pass')).toEqual([]);
    expect(d.calls).toHaveLength(control.limits.aiRetries + 1);
    expect(d.record()).toMatchObject({ owed: 'now', lastError: expect.stringContaining('read no documents') });
  });

  it('waits when the room has no documents, and runs once it has some', async () => {
    let docs: unknown[] = [];
    const d = await owingDeal({ list: () => docs });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual([]);
    expect(d.record()).toMatchObject({ owed: 'now', waiting: 'documents', attempts: 0 });
    docs = [ONE_DOCUMENT];
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
  });

  it('waits for a checklist, and pays on the next tick once one is imported', async () => {
    let rows: ChecklistRow[] = [];
    const d = await owingDeal({ rows: () => rows });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup']);
    expect(d.record()).toMatchObject({ owed: 'now', waiting: 'checklist' });
    rows = [ROW];
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
    expect(d.record().owed).toBe(false);
  });

  it('counts neither a check that is already running nor an unreachable service as an attempt', async () => {
    const busy = await owingDeal({ pass: failed({ kind: 'rejected', reason: 'busy', message: 'A check is already running' }) });
    await autoRunTick(busy.store, busy.dealId);
    expect(busy.record()).toMatchObject({ owed: 'now', attempts: 0 });
    const down = await owingDeal({ lookup: failed({ kind: 'unreachable', message: 'no route to the service' }) });
    await autoRunTick(down.store, down.dealId);
    expect(down.record()).toMatchObject({ owed: 'now', attempts: 0, lastError: expect.stringContaining('no route') });
  });

  it('keeps an owe that a run wrote while the pass was running, and pays it too', async () => {
    let passes = 0;
    const d = await owingDeal({
      pass: async () => {
        if (++passes === 1) editRecord(d.store, d.dealId, (record) => ({ ...record, owed: 'now' }));
        return ok(PASS);
      },
    });
    await autoRunTick(d.store, d.dealId);
    expect(passes).toBe(2);
    expect(d.record().owed).toBe(false);
  });

  it('runs one payment at a time for a deal', async () => {
    const d = await owingDeal();
    await Promise.all([autoRunTick(d.store, d.dealId), autoRunTick(d.store, d.dealId)]);
    expect(d.calls).toEqual(['lookup', 'pass']);
  });
});

describe('the host pays by itself', () => {
  it('pays when a run makes the record payable', async () => {
    const d = await owingDeal({}, 'quiet');
    const stop = watchAutoRun(d.store);
    confirmQuiet(d.store, d.dealId);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
  });
});
