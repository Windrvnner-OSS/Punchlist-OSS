import { expect, it } from 'vitest';
import { Combined, type Line, type RecChange } from '../../src/backend/changeLog';

import { diligenceQuestions } from './dealList';

const dealId = 'deal';
const requests = new Map(diligenceQuestions().slice(0, 2_001).map((text, index) => [`question-${index}`, text]));
const ids = [...requests.keys()];
const officeAnswer = 'The amended schedule was executed at financial close. See the closing binder.';
const homeAnswer = 'The counterpart remains unsigned. Counsel expects delivery before first drawdown.';
const newerClashes = ids.slice(1, 102);

function revision(id: string, source: string, response = '', base: string[] = []): RecChange {
  const text = requests.get(id) ?? 'Provide the executed direct agreement for the project’s senior lenders.';
  return { id, kind: 'question', ver: `${source}/${id}`, base, data: { id, dealId, text, response } };
}

function journal(pc: string, seq: number, recs: RecChange[], extra?: Pick<Line, 'index' | 'purge'>): Line {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  return { v: 1, pc, seq, at, by: pc, from: pc, recs, ...extra };
}

function populatedJournal() {
  const combined = new Combined();
  const initial = ids.map((id) => revision(id, 'initial'));
  combined.add(journal('office', 1, initial, {
    index: { dealId, add: initial.map(({ kind, id }) => ({ kind, id })) },
  }));
  return combined;
}

function addClashes(combined: Combined, clashing: string[], seq: number) {
  const left = clashing.map((id) => revision(id, 'office', officeAnswer, [`initial/${id}`]));
  const right = clashing.map((id) => revision(id, 'home', homeAnswer, [`initial/${id}`]));
  combined.add(journal('office', seq, left));
  combined.add(journal('home', seq, right));
}

function clashingJournal() {
  const combined = populatedJournal();
  addClashes(combined, newerClashes, 2);
  return combined;
}

it('removes a resolved clash and keeps every other clash in the attention list', () => {
  const combined = clashingJournal();
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(newerClashes);

  const [resolved, ...remaining] = newerClashes;
  const choice = revision(resolved, 'chosen', officeAnswer, [`office/${resolved}`, `home/${resolved}`]);
  combined.add(journal('office', 3, [choice]));
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(remaining);
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(remaining);
});

it('clears cached clashes when their deal is purged', () => {
  const combined = clashingJournal();
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(newerClashes);

  combined.add(journal('office', 3, [], { purge: dealId }));
  expect(combined.attention().clashes).toEqual([]);
});

it('shows an older record first even when it clashes after the other records', () => {
  const combined = clashingJournal();
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(newerClashes);

  const oldest = ids[0];
  addClashes(combined, [oldest], 3);
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual([oldest, ...newerClashes]);
});

it('keeps a clash between two concurrent first versions in attention', () => {
  const combined = populatedJournal();
  const id = 'new-question';
  combined.add(journal('office', 2, [revision(id, 'office', officeAnswer)]));
  expect(combined.attention().clashes).toEqual([]);
  combined.add(journal('home', 2, [revision(id, 'home', homeAnswer)]));
  expect(combined.attention().clashes.map(({ id, heads }) => [id, heads.length])).toEqual([
    ['new-question', 2],
  ]);
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(['new-question']);
});
