// #742: two PCs linked one file to two deals before syncing; only one deal may write into it afterwards.
import { expect, it } from 'vitest';
import { expectOk } from '../expectOk';
import { CreateDeal } from '../../src/app/commands/deals';
import { keepImportedLog, logOf, updateQaLog } from '../../src/app/qaLog';
import { emptyDeal, freshStore, make } from './dealKit';
import { files, importedLog, PATH } from './qaLogFixture';

/** Both deals name the file as their log, as after two unsynced PCs each linked it (#742). */
async function twoDealsOnOneFile() {
  const app = make();
  const first = await emptyDeal(app, 'Proseware');
  const workbook = files();
  app.store.services.qaLogs = workbook.f;
  await keepImportedLog(app.store, first, { ...importedLog, path: PATH });
  await app.store.dispatch(CreateDeal, { name: 'Contoso', folders: [] });
  const second = Object.keys(app.store.get().deals).find((id) => id !== first)!;
  await app.store.loadDeal(second);
  const log = logOf(app.store, first)!;
  const deal = app.store.get().deals[second];
  const written = await app.repo.transaction({
    writes: [{ kind: 'deal', id: second, data: { ...deal, qaLogs: [log] }, expectedRev: deal.rev }],
  });
  expectOk(written);
  const store = await freshStore(app.store, first);
  for (const id of [first, second]) await store.loadDeal(id, { gaps: false });
  return { store, workbook, ids: [first, second].sort() };
}

it('refuses the update for the deal that does not own the shared file and asks for another file (#742)', async () => {
  const { store, workbook, ids: [owner, other] } = await twoDealsOnOneFile();
  expect(logOf(store, other)).toBeDefined();
  const refused = await updateQaLog(store, other);
  expect(refused).toMatchObject({ kind: 'failed', error: { message: expect.stringMatching(/Choose another file$/) } });
  expect(refused).toMatchObject({ error: { message: expect.stringMatching(/already uses “Lender A Q&A\.xlsx”/) } });
  expect(workbook.saves).toEqual([]);
  expect(await updateQaLog(store, owner)).toMatchObject({ kind: 'updated' });
});
