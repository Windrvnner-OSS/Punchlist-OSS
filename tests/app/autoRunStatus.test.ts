// @vitest-environment node
// What `status` says about the lookup and the first check a deal owes after indexing (#1739).
import { describe, expect, it } from 'vitest';
import { DealStatus } from '../../src/app/actions/readStatus';
import { LookUpKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { CheckNewDocuments } from '../../src/app/actions/checkNewDocuments';
import { editRecord } from '../../src/app/autoRun';
import { autoRunTick } from '../../src/app/autoRunTick';
import { fail, ok } from '../../src/domain/result';
import { owingDeal, ROW } from './autoRunKit';

const statusOf = async (d: Awaited<ReturnType<typeof owingDeal>>) => {
  const result = await DealStatus.run(d.store, DealStatus.input.parse({ deal: d.dealId }));
  if (!result.ok) throw new Error(result.error.message);
  return (result.value as { autoRun: unknown }).autoRun;
};

describe('status.autoRun', () => {
  it('is null for a deal that owes nothing', async () => {
    const d = await owingDeal();
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false }));
    expect(await statusOf(d)).toBeNull();
  });

  it('says quiet while only the watch found documents, and what is next once payable', async () => {
    const d = await owingDeal({}, 'quiet');
    expect(await statusOf(d)).toMatchObject({ state: 'quiet' });
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: 'now' }));
    expect(await statusOf(d)).toMatchObject({ state: 'lookup' });
  });

  it('says what a running lookup and a running check are', async () => {
    const seen: unknown[] = [];
    const d = await owingDeal({
      lookup: async () => {
        seen.push(await statusOf(d));
        return ok({ sent: 1, parties: [], changes: [], notes: [] });
      },
      pass: async () => {
        seen.push(await statusOf(d));
        return ok({ written: [], gaps: [], unsettled: [], marked: [] });
      },
    });
    await autoRunTick(d.store, d.dealId);
    expect(seen).toEqual([expect.objectContaining({ state: 'lookup' }), expect.objectContaining({ state: 'check' })]);
  });

  it('says failed with the exact error', async () => {
    const d = await owingDeal({ lookup: async () => fail({ kind: 'failed', message: 'model said: overloaded' }) });
    await autoRunTick(d.store, d.dealId);
    expect(await statusOf(d)).toMatchObject({ state: 'failed', error: expect.stringContaining('overloaded') });
  });

  it('says retrying with the exact error while the service is away', async () => {
    const d = await owingDeal({ lookup: async () => fail({ kind: 'unreachable', message: 'no route to the model' }) });
    await autoRunTick(d.store, d.dealId);
    expect(await statusOf(d)).toMatchObject({ state: 'retrying', error: expect.stringContaining('no route') });
  });

  it('says waiting for a checklist, and waiting for documents', async () => {
    const noList = await owingDeal({ rows: () => [] });
    await autoRunTick(noList.store, noList.dealId);
    expect(await statusOf(noList)).toMatchObject({ state: 'waiting', waiting: 'checklist' });
    const noDocs = await owingDeal({ list: () => [] });
    await autoRunTick(noDocs.store, noDocs.dealId);
    expect(await statusOf(noDocs)).toMatchObject({ state: 'waiting', waiting: 'documents' });
  });

  it('says a lookup that read no documents from a room that has them did not settle', async () => {
    const d = await owingDeal({ lookup: async () => ok({ sent: 0, parties: [], changes: [], notes: [] }) });
    await autoRunTick(d.store, d.dealId);
    expect(await statusOf(d)).toMatchObject({ state: 'failed', error: expect.stringContaining('read no documents') });
  });

  it('says declined after a declined run, until a lookup or a check runs', async () => {
    const d = await owingDeal({ rows: () => [ROW] });
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false, declinedAt: '2026-12-14T12:00:00.000Z' }));
    expect(await statusOf(d)).toMatchObject({ state: 'declined', declinedAt: '2026-12-14T12:00:00.000Z' });
    await LookUpKeyInformation.run(d.store, { dealId: d.dealId });
    expect(await statusOf(d)).toBeNull();
    editRecord(d.store, d.dealId, (record) => ({ ...record, declinedAt: '2026-12-14T12:00:00.000Z' }));
    await CheckNewDocuments.run(d.store, { dealId: d.dealId });
    expect(await statusOf(d)).toBeNull();
  });
});
