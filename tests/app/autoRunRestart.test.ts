// @vitest-environment node
// What a host start owes: every ready deal that is not declined finishes its follow-up, so a run the app was closed in
// the middle of is finished; an import switched off stays off (#1739).
import { describe, expect, it, vi } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { chooseAutoRun, editRecord, oweAfterRun, recordDecline } from '../../src/app/autoRun';
import { watchAutoRun } from '../../src/app/autoRunTick';
import { freshen } from '../../src/app/folderWatch';
import { ok } from '../../src/domain/result';
import { owingDeal } from './autoRunKit';

/** a ready deal whose record owes nothing, as one that was settled, never marked or lost its mark with the app */
const settledDeal = async () => {
  const d = await owingDeal({}, 'now');
  editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false }));
  return d;
};

const startAndWait = async (d: Awaited<ReturnType<typeof settledDeal>>, ms = 30) => {
  const stop = watchAutoRun(d.store);
  await new Promise((resolve) => setTimeout(resolve, ms));
  stop();
};

describe('a host start', () => {
  it('finishes the follow-up of a ready deal that is not declined', async () => {
    const d = await settledDeal();
    const stop = watchAutoRun(d.store);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
    expect(d.record().owed).toBe(false);
  });

  it('pays nothing for a deal declined by a run that started and never recorded its end', async () => {
    const d = await settledDeal();
    recordDecline(d.store, d.dealId);
    await startAndWait(d);
    expect(d.calls).toEqual([]);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('pays nothing for a deal whose first index was switched off', async () => {
    const d = await settledDeal();
    chooseAutoRun(d.store, d.dealId, false);
    editRecord(d.store, d.dealId, (record) => ({ ...record, declinedAt: undefined }));
    await startAndWait(d);
    expect(d.calls).toEqual([]);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('still pays an owe an earlier undeclined run left, and that payment clears the decline', async () => {
    const d = await owingDeal({}, 'now');
    recordDecline(d.store, d.dealId);
    const stop = watchAutoRun(d.store);
    await vi.waitFor(() => expect(d.calls).toEqual(['lookup', 'pass']));
    stop();
    expect(d.record().owed).toBe(false);
    expect(d.record().declinedAt).toBeUndefined();
  });

  it('settles a first-index decline whose end was never saved, so a later run is not declined by it', async () => {
    const d = await settledDeal();
    chooseAutoRun(d.store, d.dealId, false);
    await startAndWait(d);
    expect(d.record().declineFirstIndex).toBeUndefined();
    expect(d.record().declinedAt).toEqual(expect.any(String));
    chooseAutoRun(d.store, d.dealId, true);
    expect(d.record().declineFirstIndex).toBe(false);
  });

  it('pays nothing for a closed deal', async () => {
    const d = await settledDeal();
    await d.store.dispatch(EditDeal, { dealId: d.dealId, group: 'closed' });
    await startAndWait(d);
    expect(d.calls).toEqual([]);
    expect(d.record().owed).toBe(false);
  });

  it('leaves a quiet owe quiet, so the watch still waits for a quiet poll', async () => {
    const d = await owingDeal({}, 'quiet');
    await startAndWait(d);
    expect(d.calls).toEqual([]);
    expect(d.record().owed).toBe('quiet');
  });
});

describe('a run that is declined', () => {
  const stuckRoom = async (d: Awaited<ReturnType<typeof settledDeal>>) => {
    d.store.services.docs = {
      ...d.store.services.docs,
      freshen: async () => ok('running' as const),
      poll: () => new Promise(() => {}),
    };
  };

  it('is declined as soon as it starts, so a host stop before its end keeps it off', async () => {
    const d = await settledDeal();
    await stuckRoom(d);
    void freshen(d.store, d.dealId, { byCommand: true, declined: true });
    await vi.waitFor(() => expect(d.record().declinedAt).toEqual(expect.any(String)));
    expect(d.record().owed).toBe(false);
  });

  it('is declined when a declined command joins a run that was already going', async () => {
    const d = await settledDeal();
    await stuckRoom(d);
    void freshen(d.store, d.dealId);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(d.record().declinedAt).toBeUndefined();
    void freshen(d.store, d.dealId, { byCommand: true, declined: true });
    expect(d.record().declinedAt).toEqual(expect.any(String));
    await startAndWait(d);
    expect(d.calls).toEqual([]);
  });

  it('is replaced by a later undeclined run that starts, so a host stopped in that run still owes it', async () => {
    const d = await settledDeal();
    await stuckRoom(d);
    recordDecline(d.store, d.dealId);
    void freshen(d.store, d.dealId, { byCommand: true });
    await vi.waitFor(() => expect(d.record().declinedAt).toBeUndefined());
    await startAndWait(d);
    expect(d.calls).toEqual(['lookup', 'pass']);
  });

  it('writes nothing when a declined command joins a look that has not started a run', async () => {
    const d = await settledDeal();
    d.store.services.docs = { ...d.store.services.docs, freshen: async () => ok('same' as const) };
    const first = freshen(d.store, d.dealId);
    void freshen(d.store, d.dealId, { byCommand: true, declined: true });
    await first;
    expect(d.record().declinedAt).toBeUndefined();
  });

  it('leaves seq alone, so a payment running now settles without paying again', async () => {
    const d = await settledDeal();
    const before = d.record().seq;
    recordDecline(d.store, d.dealId);
    expect(d.record().seq).toBe(before);
  });

  it('owes nothing when its end finds documents, and a later undeclined end owes again', async () => {
    const d = await settledDeal();
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: true, declined: true });
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: true, declined: false });
    expect(d.record()).toMatchObject({ owed: 'now' });
    expect(d.record().declinedAt).toBeUndefined();
  });
});
