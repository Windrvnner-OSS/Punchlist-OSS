import { expect, it } from 'vitest';
import { Combined, type Line, type RecChange } from '../../src/backend/changeLog';
import { ChangeLogAttention } from '../../src/backend/changeLogAttention';
import type { RecordKind } from '../../src/domain/model';

const dealId = 'deal';
const ids = Array.from({ length: 2_001 }, (_, index) => `question-${index}`);
const newerClashes = ids.slice(1, 102);
const keyOf = (id: string) => `question/${id}`;

function revision(id: string, source: string, text: string, base: string[] = []): RecChange {
  return { id, kind: 'question', ver: `${source}/${id}`, base, data: { id, dealId, text } };
}

function journal(pc: string, seq: number, recs: RecChange[], extra?: Pick<Line, 'index' | 'purge'>): Line {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  return { v: 1, pc, seq, at, by: pc, from: pc, recs, ...extra };
}

function populatedJournal() {
  const combined = new Combined();
  // Drive attention directly while the real journal determines which heads are standing.
  const attention = new ChangeLogAttention();
  const initial = ids.map((id) => revision(id, 'initial', 'First version'));
  combined.add(journal('office', 1, initial, {
    index: { dealId, add: initial.map(({ kind, id }) => ({ kind, id })) },
  }));
  for (const id of ids) attention.firstVersion(keyOf(id));
  const read = (kind: RecordKind, id: string) => combined.state(kind, id);
  const clashes = () => attention.current(read).map(({ id }) => id);
  return { combined, attention, clashes };
}

function addClashes(combined: Combined, clashing: string[], seq: number) {
  const left = clashing.map((id) => revision(id, 'office', 'Office edit', [`initial/${id}`]));
  const right = clashing.map((id) => revision(id, 'home', 'Home edit', [`initial/${id}`]));
  combined.add(journal('office', seq, left));
  combined.add(journal('home', seq, right));
}

function clashingJournal() {
  const fixture = populatedJournal();
  addClashes(fixture.combined, newerClashes, 2);
  for (const id of newerClashes) fixture.attention.changed(keyOf(id), 3);
  return fixture;
}

it('removes a resolved clash and keeps every other clash in the attention list', () => {
  const { combined, attention, clashes } = clashingJournal();
  expect(clashes()).toEqual(newerClashes);

  const [resolved, ...remaining] = newerClashes;
  const choice = revision(resolved, 'chosen', 'Office edit', [`office/${resolved}`, `home/${resolved}`]);
  combined.add(journal('office', 3, [choice]));
  attention.changed(keyOf(resolved), 4);
  expect(clashes()).toEqual(remaining);
  expect(clashes()).toEqual(remaining);
});

it('clears cached clashes when their deal is purged', () => {
  const { combined, attention, clashes } = clashingJournal();
  expect(clashes()).toEqual(newerClashes);
  expect(combined.attention().clashes.map(({ id }) => id)).toEqual(newerClashes);

  combined.add(journal('office', 3, [], { purge: dealId }));
  for (const id of newerClashes) attention.changed(keyOf(id), 3);
  expect(clashes()).toEqual([]);
  expect(combined.attention().clashes).toEqual([]);
});

it('shows an older record first even when it clashes after the other records', () => {
  const { combined, attention, clashes } = clashingJournal();
  expect(clashes()).toEqual(newerClashes);

  const oldest = ids[0];
  addClashes(combined, [oldest], 3);
  attention.changed(keyOf(oldest), 3);
  expect(clashes()).toEqual([oldest, ...newerClashes]);
});
