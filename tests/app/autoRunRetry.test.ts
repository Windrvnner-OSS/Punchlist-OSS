// @vitest-environment node
// What happens to a follow-up that fails, is stopped, or waits through a restart (#1739).
import { describe, expect, it, vi } from 'vitest';
import { editRecord, oweAfterRun } from '../../src/app/autoRun';
import { autoRunTick, watchAutoRun } from '../../src/app/autoRunTick';
import { EditDeal } from '../../src/app/commands/deals';
import { control } from '../../src/control';
import { fail, ok, type Failure } from '../../src/domain/result';
import { expectOk } from '../expectOk';
import { ROW, owingDeal } from './autoRunKit';
import { AddDealItems } from '../../src/app/commands/checklist';
import type { ChecklistRow } from '../../src/ports';

const failing = (failure: Failure) => async () => fail<never>(failure);
const ATTEMPTS = control.limits.aiRetries + 1;

describe('a follow-up that fails', () => {
  it('is tried once more a tick at a time, up to the retries, then rests with the exact error', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'failed', message: 'model said: overloaded' }) });
    for (let i = 0; i < ATTEMPTS + 3; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls).toHaveLength(ATTEMPTS);
    expect(d.record()).toMatchObject({
      owed: 'now', attempts: ATTEMPTS, lastError: expect.stringContaining('overloaded'),
    });
  });

  it('starts over with its attempts when a later run finds documents', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'failed', message: 'nope' }) });
    for (let i = 0; i < ATTEMPTS; i++) await autoRunTick(d.store, d.dealId);
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: true, declined: false });
    expect(d.record().attempts).toBe(0);
  });

  it('records and counts nothing when the stop ended it', async () => {
    const d = await owingDeal({ pass: failing({ kind: 'unreachable', reason: 'stopped', message: 'stopped' }) });
    await autoRunTick(d.store, d.dealId);
    expect(d.record()).toMatchObject({ owed: 'now', attempts: 0 });
    expect(d.record().lastError).toBeUndefined();
  });

  it('does not count an unreachable service, however many ticks it lasts', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'unreachable', message: 'no route to the model' }) });
    for (let i = 0; i < ATTEMPTS + 2; i++) await autoRunTick(d.store, d.dealId);
    expect(d.calls).toHaveLength(ATTEMPTS + 2);
    expect(d.record()).toMatchObject({ attempts: 0, lastError: expect.stringContaining('no route') });
  });

  it('does not count a missing sign-in', async () => {
    const d = await owingDeal({ lookup: failing({ kind: 'rejected', reason: 'signedOut', message: 'sign in' }) });
    await autoRunTick(d.store, d.dealId);
    expect(d.record()).toMatchObject({ attempts: 0, lastError: expect.stringContaining('sign in') });
  });
});

describe('a follow-up through a restart and a deal that goes away', () => {
  it('is paid once when the host starts, with the attempts it had kept', async () => {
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

  it('starts its attempts over when the host starts, so a deal that rested is paid again', async () => {
    let failing = true;
    const d = await owingDeal({
      lookup: async () => (failing
        ? fail({ kind: 'failed', message: 'nope' })
        : ok({ sent: 1, parties: [], details: '' })),
    });
    for (let i = 0; i < ATTEMPTS + 1; i++) await autoRunTick(d.store, d.dealId);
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
