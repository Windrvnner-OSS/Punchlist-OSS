import { expect, it } from 'vitest';
import { documentJournal } from '../../src/backend/documentJournal';
import { familyRound, familyViews } from '../../src/backend/familyRound';
import { candidatePairKey } from '../../src/backend/meaningSearch';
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

function round(peer: ReturnType<typeof journals>['office'], view: ReturnType<typeof familyViews>, calls: Calls) {
  return familyRound({
    read: () => peer.read('deal'), append: (line) => peer.appendFamily('deal', line),
    claim: async (keys) => keys, release: async () => {}, stopped: () => false,
    score: async (scored) => {
      calls.score += scored.length;
      return { model: 'small', scores: new Map(scored.map((pair) => [candidatePairKey(pair), 0.95])) };
    },
    available: async (ids) => new Set(ids),
    sources: {
      text: async () => ({ text: 'A document with enough shared text for agreement', pages: null }),
      markup: async () => null,
    },
    model: async () => ({
      input: 100_000, output: 10_000, retry: { sleep: async () => {} },
      recordInvented: (handle) => { throw new Error(handle); },
      send: async (prompt: string) => {
        calls.model++;
        return { text: confirmPairs(prompt) };
      },
    }),
  }, view);
}

/** A model that confirms every two-document group it is shown. */
function confirmPairs(prompt: string): string {
  const components: { docs: { handle: string }[] }[] = JSON.parse(prompt.split('\nComponents:\n')[1]);
  const families = components.map(({ docs }) => docs.map(({ handle }) => handle)).filter((group) => group.length === 2);
  return JSON.stringify({ decisions: { families, comparisons: [] } });
}

type Calls = { score: number; model: number };

it('shows the first PC families on a second PC with its own views and no repeat scoring or model call', async () => {
  const { office, home } = journals();
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await round(office, officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.score).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await round(home, familyViews(), calls);
  const shown = familyViews()(home.read('deal'));
  expect(calls).toEqual(afterOffice);
  expect(shown.decisions).toEqual(decided);
  expect(shown.outcomes).toEqual(officeView(office.read('deal')).outcomes);
});

it('shows model-confirmed families on a second PC after the first PC made the model calls', async () => {
  const { office, home } = journals(false);
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await round(office, officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.model).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await round(home, familyViews(), calls);
  expect(calls).toEqual(afterOffice);
  expect(familyViews()(home.read('deal')).decisions).toEqual(decided);
});
