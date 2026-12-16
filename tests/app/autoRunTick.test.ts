// @vitest-environment node
// Paying what a deal owes after indexing: the lookup, then the first check (#1739).
import { CreateFinding } from '../../src/app/commands/findings';
import { describe, expect, it, vi } from 'vitest';
import { confirmQuiet, editRecord } from '../../src/app/autoRun';
import { autoRunTick, watchAutoRun } from '../../src/app/autoRunTick';
import { fail, ok, type Failure } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { ONE_DOCUMENT, PASS, ROW, owingDeal } from './autoRunKit';

const failed = (failure: Failure) => async () => fail<never>(failure);

describe('paying the follow-up', () => {
  it('looks up, then checks, and owes nothing afterwards', async () => {
    const d = await owingDeal();
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
    expect(d.record()).toMatchObject({ owed: false });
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
    expect(d.record()).toMatchObject({
      owed: 'now', lastError: expect.stringContaining('the model said no'),
    });
  });

  it('does not look up again once the lookup is settled', async () => {
    const d = await owingDeal();
    await autoRunTick(d.store, d.dealId);
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: 'now' }));
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass', 'pass']);
  });

  it('does not check after a lookup that read no documents from a full room, and keeps the error', async () => {
    const d = await owingDeal({ lookup: async () => ok({ sent: 0, parties: [], changes: [], notes: [] }) });
    for (let i = 0; i < 3; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls.filter((call) => call === 'pass')).toEqual([]);
    expect(d.calls).toEqual(['lookup']);
    expect(d.record()).toMatchObject({ owed: 'now', lastError: expect.stringContaining('read no documents') });
  });

  it('waits when the room has no documents, and runs once it has some', async () => {
    let docs: unknown[] = [];
    const d = await owingDeal({ list: () => docs });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual([]);
    expect(d.record()).toMatchObject({ owed: 'now', waiting: 'documents' });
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

  it('does not wait for a checklist when the deal has findings that this start has not loaded yet', async () => {
    const d = await owingDeal({ rows: () => [] });
    await d.store.dispatch(CreateFinding, { dealId: d.dealId, title: 'Covenant', workstream: 'Legal' });
    // a host start loads deal headers only: the findings stay in the repository until the deal's records are read
    const state = d.store.get();
    (d.store as unknown as { set: (next: unknown) => void }).set({
      ...state, findings: {}, dealLoad: { ...state.dealLoad, [d.dealId]: undefined },
    });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
    expect(d.record().owed).toBe(false);
  });

  it('keeps a check that is already running and an unreachable service owed, the service marked away', async () => {
    const running = failed({ kind: 'rejected', reason: 'busy', message: 'A check is already running' });
    const busy = await owingDeal({ pass: running });
    await autoRunTick(busy.store, busy.dealId);
    expect(busy.record()).toMatchObject({ owed: 'now' });
    const down = await owingDeal({ lookup: failed({ kind: 'unreachable', message: 'no route to the service' }) });
    await autoRunTick(down.store, down.dealId);
    expect(down.record()).toMatchObject({ owed: 'now', away: true, lastError: expect.stringContaining('no route') });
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
