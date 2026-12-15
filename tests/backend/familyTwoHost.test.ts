// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { familyViews } from '../../src/backend/familyRound';
import { ATTACHED } from '../../src/backend/roomPath';
import { resultValue } from '../../src/domain/result';
import { runFamilyRound } from './familyRoundKit';
import { openMeaningPc, peerDocumentJournal } from './meaningTwoHostKit';

test('families shows the first PC’s confirmed drafts on a second PC without repeat scoring', async (context) => {
  const root = mkdtempSync(path.join(tmpdir(), 'family-two-host-'));
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'shared');
  const office = await openMeaningPc(context, root, 'office', shared);
  resultValue(await office.store.dispatch(CreateDeal, { name: 'Acquisition', folders: [] }));
  const [deal] = Object.keys(office.store.get().deals);
  const officeJournal = peerDocumentJournal(office, shared);
  for (const [docId, rel] of [['draft-a', 'January/Agreement.pdf'], ['draft-b', 'February/Agreement.pdf']]) {
    officeJournal.append(deal, {
      docId, hash: docId, name: 'Agreement.pdf', folder: ATTACHED, rel,
      words: ['one', 'two', 'three', 'four', 'five', 'six', docId],
      summary: 'Agreement', stated: {},
    });
  }
  const officeCalls = { score: 0, model: 0 };
  await runFamilyRound(officeJournal, deal, familyViews(), officeCalls);
  expect(officeCalls.score).toBeGreaterThan(0);
  expect(officeCalls.model).toBeGreaterThan(0);
  const shown = await office.command('families');
  expect(shown).toMatchObject({
    status: 0, body: { ok: true, data: { total: 1 } },
  });
  expect(shown.body.data.families[0].drafts).toHaveLength(2);
  expect(shown.body.data.families[0].drafts).toEqual(expect.arrayContaining([
    expect.objectContaining({ docId: 'draft-a' }),
    expect.objectContaining({ docId: 'draft-b' }),
  ]));

  const home = await openMeaningPc(context, root, 'home', shared);
  expect(await home.command('families')).toEqual(shown);
  const homeCalls = { score: 0, model: 0 };
  await runFamilyRound(peerDocumentJournal(home, shared), deal, familyViews(), homeCalls);
  expect(homeCalls).toEqual({ score: 0, model: 0 });
});
