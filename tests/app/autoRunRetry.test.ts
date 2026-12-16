// @vitest-environment node
// What happens to a follow-up that fails, is stopped, or waits through a restart (#1739).
import { describe, expect, it, vi } from 'vitest';
import { editRecord, oweAfterRun } from '../../src/app/autoRun';
import { autoRunTick, watchAutoRun } from '../../src/app/autoRunTick';
import { EditDeal } from '../../src/app/commands/deals';
import { fail, ok, type Failure } from '../../src/domain/result';
import { expectOk } from '../expectOk';
import { ROW, owingDeal } from './autoRunKit';
import { AddDealItems } from '../../src/app/commands/checklist';
import type { ChecklistRow } from '../../src/ports';

const failing = (failure: Failure) => async () => fail<never>(failure);

describe('a follow-up that fails', () => {
  it('is paid once, then kept with its exact error and not asked again by the rounds', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'failed', message: 'model said: overloaded' }) });
    for (let i = 0; i < 4; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup']);
    expect(d.record()).toMatchObject({ owed: 'now', lastError: expect.stringContaining('overloaded') });
  });

  it('is paid again when a later run finds documents, with the old error gone', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'failed', message: 'nope' }) });
    await autoRunTick(d.store, d.dealId);
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: true, declined: false });
    expect(d.record().lastError).toBeUndefined();
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'lookup']);
  });

  it('records nothing when the stop ended it', async () => {
    const d = await owingDeal({ pass: failing({ kind: 'unreachable', reason: 'stopped', message: 'stopped' }) });
    await autoRunTick(d.store, d.dealId);
    expect(d.record().owed).toBe('now');
    expect(d.record().lastError).toBeUndefined();
  });

  it('is paid again by every round while the service is unreachable, with the exact error kept', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'unreachable', message: 'no route to the model' }) });
    for (let i = 0; i < 4; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls).toHaveLength(4);
    expect(d.record()).toMatchObject({ away: true, lastError: expect.stringContaining('no route') });
  });

  it('is paid again by every round while the sign-in is missing', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'rejected', reason: 'signedOut', message: 'sign in' }) });
    for (let i = 0; i < 2; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls).toHaveLength(2);
    expect(d.record()).toMatchObject({ away: true, lastError: expect.stringContaining('sign in') });
  });
});

describe('a follow-up through a restart and a deal that goes away', () => {
  it('is paid once when the host starts', async () => {
    const d = await owingDeal();
    const stop = watchAutoRun(d.store);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
    expect(d.record().owed).toBe(false);
  });

  it('pays at once when the items arrive, not at the next round', async () => {
    let rows: ChecklistRow[] = [];
    const d = await owingDeal({ rows: () => rows });
    const stop = watchAutoRun(d.store);
    await autoRunTick(d.store, d.dealId);
    expect(d.record().waiting).toBe('checklist');
    rows = [ROW];
    const added = await d.store.dispatch(AddDealItems, {
      dealId: d.dealId, fresh: true, items: [{ text: 'An item', from: [{ layer: 'deal', value: '' }] }],
    });
    expectOk(added);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
  });

  it('is paid again by a new host after its payment failed', async () => {
    let failing = true;
    const d = await owingDeal({
      lookup: async () => (failing
        ? fail({ kind: 'failed', message: 'nope' })
        : ok({ sent: 1, parties: [], changes: [], notes: [] })),
    });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls.filter((call) => call === 'pass')).toEqual([]);
    failing = false;
    const stop = watchAutoRun(d.store);
    await vi.waitFor(() => expect(d.calls).toContain('pass'));
    stop();
  });

  it('pays a declined, owed record once, not twice', async () => {
    const d = await owingDeal();
    editRecord(d.store, d.dealId, (record) => ({ ...record, declinedAt: '2026-12-14T12:00:00.000Z' }));
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
  });

  it('is not paid for a deal that is closed, and is dropped for one that is gone', async () => {
    const closed = await owingDeal();
    await closed.store.dispatch(EditDeal, { dealId: closed.dealId, group: 'closed' });
    await autoRunTick(closed.store, closed.dealId);
    expect(closed.calls).toEqual([]);
    expect(closed.record().owed).toBe('now');
    await autoRunTick(closed.store, 'd_gone');
    expect(closed.calls).toEqual([]);
  });
});
