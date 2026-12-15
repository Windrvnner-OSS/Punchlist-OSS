// @vitest-environment node
// `--auto-run=false` keeps one run from owing a lookup and a check; everything else owes them (#1739).
import { describe, expect, it } from 'vitest';
import { whenIndexed } from './indexingTestCompletion';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { LookForNewDocuments } from '../../src/app/actions/lookForNewDocuments';
import { editRecord, readRecord } from '../../src/app/autoRun';
import { AddFolders, CreateDeal, RestoreFolder } from '../../src/app/commands/deals';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

const FOLDER = { path: 'C:\\Deals\\Proseware\\VDR export', label: 'Data room', files: 900, size: '2.0 GB' };
const DEAL_ID = 'd_01HXXXXXXXXXXXXXXXXV000001';
const SECOND = { path: 'C:\\Deals\\Proseware\\Legal', label: 'Legal', files: 10, size: '1 MB' };

async function created(autoRun?: boolean) {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [FOLDER], indexHere: true, autoRun });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await whenIndexed(made.store, dealId);
  return { ...made, dealId, record: () => readRecord(made.store, dealId) };
}

describe('the off switch on a first index', () => {
  it('owes nothing, and says so, when the deal is created with autoRun false', async () => {
    const d = await created(false);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('owes the lookup and the check when nobody said anything', async () => {
    const d = await created();
    expect(d.record().owed).toBe('now');
  });

  it('applies to the folders added to a ready deal, and only to that run', async () => {
    const d = await created();
    await d.store.dispatch(AddFolders, { dealId: d.dealId, folders: [SECOND], indexHere: true, autoRun: false });
    await whenIndexed(d.store, d.dealId);
    expect(d.record()).toMatchObject({ owed: 'now', declinedAt: expect.any(String) });
  });

  it('is an input of every command that starts indexing, and takes only a boolean', () => {
    const parsed = (schema: { safeParse(value: unknown): { success: boolean } }, extra: object) =>
      schema.safeParse({ ...extra, autoRun: false }).success;
    expect(parsed(CreateDeal.input, { name: 'P', folders: [] })).toBe(true);
    expect(parsed(AddFolders.input, { dealId: DEAL_ID, folders: [FOLDER] })).toBe(true);
    expect(parsed(RestoreFolder.input, { dealId: DEAL_ID, path: 'C:\\x' })).toBe(true);
    expect(CreateDeal.input.safeParse({ name: 'P', folders: [], autoRun: 'no' }).success).toBe(false);
  });

  it('applies to IndexDeal on a deal whose indexing did not start with the creation', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [FOLDER] });
    const dealId = Object.values(made.store.get().deals)[0].id;
    await IndexDeal.run(made.store, { dealId, autoRun: false });
    await whenIndexed(made.store, dealId);
    expect(readRecord(made.store, dealId)).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });
});

describe('the off switch on a scan', () => {
  async function scanned(autoRun?: boolean) {
    const d = await created();
    editRecord(d.store, d.dealId, (record) => ({ ...record, owed: false, declinedAt: undefined }));
    d.store.services.docs = { ...d.store.services.docs, freshen: async () => ok('running' as const) };
    await LookForNewDocuments.run(d.store, { dealId: d.dealId, autoRun });
    return d;
  }

  it('owes nothing for the run it found, and shows as declined', async () => {
    const d = await scanned(false);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('owes at once without it', async () => {
    const d = await scanned();
    expect(d.record().owed).toBe('now');
  });
});
