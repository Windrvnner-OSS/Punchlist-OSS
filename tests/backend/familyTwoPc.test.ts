import { expect, it } from 'vitest';
import { documentJournal } from '../../src/backend/documentJournal';
import { familyViews } from '../../src/backend/familyRound';
import { runFamilyRound } from './familyRoundKit';
import { Mem } from '../adapters/memRepo';

// Family outcomes and scores travel through the shared document journal: a second PC with its own views reuses them.
const pairs = 60;

function journals(stateVersions = true) {
  const shared = new Mem();
  const clock = () => '2026-12-09T00:00:00Z';
  const office = documentJournal({ shared, local: new Mem(), installId: 'office', clock });
  const home = documentJournal({ shared, local: new Mem(), installId: 'home', clock });
  for (let number = 0; number < pairs; number++) {
    const words = ['one', 'two', 'three', 'four', 'five', 'six'].map((word) => `${word}${number}`);
    for (const [side, folder, draft] of [['a', 'Jan', 1], ['b', 'Feb', 2]] as const) {
      const name = `Agreement${number}.pdf`;
      office.append('deal', {
        docId: `${side}${number}`, hash: `${side}${number}`, name, folder, rel: name,
        words: side === 'a' ? words : [...words, 'seven'],
        summary: 'Agreement', stated: stateVersions ? { version: { quote: `Draft ${draft}`, page: 1 } } : {},
      });
    }
  }
  return { office, home };
}

it('shows the first PC families on a second PC with its own views and no repeat scoring or model call', async () => {
  const { office, home } = journals();
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await runFamilyRound(office, 'deal', officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.score).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await runFamilyRound(home, 'deal', familyViews(), calls);
  const shown = familyViews()(home.read('deal'));
  expect(calls).toEqual(afterOffice);
  expect(shown.decisions).toEqual(decided);
  expect(shown.outcomes).toEqual(officeView(office.read('deal')).outcomes);
});

it('shows model-confirmed families on a second PC after the first PC made the model calls', async () => {
  const { office, home } = journals(false);
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await runFamilyRound(office, 'deal', officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.model).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await runFamilyRound(home, 'deal', familyViews(), calls);
  expect(calls).toEqual(afterOffice);
  expect(familyViews()(home.read('deal')).decisions).toEqual(decided);
});
