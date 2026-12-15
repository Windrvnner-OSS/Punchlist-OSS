// @vitest-environment node
// A folder look that started but never recorded its end (the host stopped between) still owes its follow-up (#1739).
import { describe, expect, it, vi } from 'vitest';
import { confirmQuiet, endLooking, markLooking, oweAfterRun, readRecord } from '../../src/app/autoRun';
import { watchAutoRun } from '../../src/app/autoRunTick';
import { owingDeal } from './autoRunKit';

const nothingOwed = async () => owingDeal({}, 'now').then(async (d) => {
  const { editRecord } = await import('../../src/app/autoRun');
  editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false }));
  return d;
});

describe('a look that was running when the host stopped', () => {
  it('is paid once when the next host starts', async () => {
    const d = await nothingOwed();
    markLooking(d.store, d.dealId, false);
    const stop = watchAutoRun(d.store);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
    expect(d.record().owed).toBe(false);
    expect(d.record().looking).toBeUndefined();
  });

  it('pays nothing when its run was declined, and still shows it as declined', async () => {
    const d = await nothingOwed();
    markLooking(d.store, d.dealId, true);
    const stop = watchAutoRun(d.store);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop();
    expect(d.calls).toEqual([]);
    expect(d.record()).toMatchObject({ owed: false, looking: 'declined', declinedAt: expect.any(String) });
  });

  it('keeps the decline until the recovered look ends, so what that look finds owes nothing', async () => {
    const d = await nothingOwed();
    markLooking(d.store, d.dealId, true);
    const stop = watchAutoRun(d.store);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop();
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: false, declined: false });
    confirmQuiet(d.store, d.dealId);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
    expect(d.record().looking).toBeUndefined();
  });

  it('records the follow-up and the look end in one write, so no stop between them loses the owe', async () => {
    const d = await nothingOwed();
    markLooking(d.store, d.dealId, false);
    const { local } = d.store.services;
    const writes: string[] = [];
    const write = local.write.bind(local);
    local.write = ((...args: Parameters<typeof local.write>) => { writes.push('write'); return write(...args); }) as never;
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: false, declined: false });
    expect(writes).toHaveLength(1);
    expect(d.record()).toMatchObject({ owed: 'quiet' });
    expect(d.record().looking).toBeUndefined();
  });

  it('is forgotten once the look recorded its end, with or without documents', async () => {
    const d = await nothingOwed();
    markLooking(d.store, d.dealId, false);
    oweAfterRun(d.store, d.dealId, { changed: false, byCommand: false, declined: false });
    expect(readRecord(d.store, d.dealId).looking).toBeUndefined();
    markLooking(d.store, d.dealId, false);
    endLooking(d.store, d.dealId);
    expect(readRecord(d.store, d.dealId).looking).toBeUndefined();
  });
});
