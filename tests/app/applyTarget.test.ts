import { expect, it } from 'vitest';
import { applyTarget } from '../../src/app/applyTarget';
import type { Plan } from '../../src/app/command';
import { initialState } from '../../src/app/state';
import { conflictOf } from '../../src/app/storeRecords';
import { type Finding, Operation, Question } from '../../src/domain/model';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const id = 'q_01HFWDXXXXXXXXXXXXXXXXXXXX';
const dealId = 'd_01HFWDXXXXXXXXXXXXXXXXXXXX';
const at = '2026-01-02T03:04:05.000Z';
const previous = Question.parse({ id, dealId, n: 1, text: 'Chosen question', rev: 2, createdAt: at, updatedAt: at });
const raw = {
  ...previous, rev: 1, text: 'Earlier question', draft: { status: 'found', text: 'Draft', forWording: '1' },
};
const other = { ...raw, text: 'Other question' };

function reopenQuestion(first: typeof raw, second: typeof raw) {
  const before = initialState();
  before.questions[id] = previous;
  const plan: Plan = {
    upserts: [{ kind: 'question', record: first, expectedRev: 2 }],
    reopen: [{ kind: 'question', id, versions: [
      { id: 'first', by: 'Person', from: 'PC A', at, data: first },
      { id: 'second', by: 'Person', from: 'PC B', at, data: second },
    ] }],
    audit: [],
  };
  const op = Operation.parse({
    id: 'op_01HFWDXXXXXXXXXXXXXXXXXXXX', command: 'ReopenConflict', input: {}, targets: [id],
    state: 'succeeded', startedAt: at,
  });
  return applyTarget(before, plan, { [id]: 3 }, op, [], { conflictOf, shownQuestion: (question) => question });
}

it('shows the parsed question after Undo and keeps both raw alternatives', () => {
  const state = reopenQuestion(raw, other);

  expect(state.questions[id]).toMatchObject({ rev: 3, text: 'Earlier question', draft: { sources: [] } });
  expect(state.conflicts[id].versions.map(({ raw }) => raw)).toStrictEqual([raw, other]);
  expect(state.conflicts[id].versions[0].raw).not.toHaveProperty('draft.sources');
});

it('keeps the previous question and the parse errors when no reopened version is readable', () => {
  const first = { ...raw, draft: { ...raw.draft, sources: null } };
  const second = { ...other, draft: { ...other.draft, sources: 'not a source list' } };
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const state = reopenQuestion(first, second);

    expect(state.questions[id]).toBe(previous);
    expect(state.conflicts[id].versions.map(({ data, raw }) => ({ data, raw }))).toStrictEqual([
      { data: null, raw: first }, { data: null, raw: second },
    ]);
    expect(notes.map(({ text }) => text)).toEqual([
      expect.stringContaining('expected array, received null'),
      expect.stringContaining('expected array, received string'),
    ]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('applies a finding receipt without enumerating the 2,000 questions in its state', () => {
  const before = initialState();
  const questions = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
    `q_${index}`, { id: `q_${index}` },
  ]));
  let enumerated = 0;
  before.questions = new Proxy(questions as typeof before.questions, {
    ownKeys(target) {
      enumerated += Reflect.ownKeys(target).length;
      return Reflect.ownKeys(target);
    },
  });
  const record = { id: 'f_1', title: 'Existing finding', rev: 1 };
  before.findings[record.id] = record as Finding;
  const op: Operation = {
    id: 'op_1', command: 'EditFinding', input: {}, targets: [record.id],
    state: 'succeeded', startedAt: '2026-11-12T09:00:00.000Z',
  };
  const upsert = { kind: 'finding' as const, record: { ...record, title: 'Updated finding' }, expectedRev: 1 };
  const plan: Plan = { upserts: [upsert], audit: [] };

  const next = applyTarget(before, plan, { [record.id]: 2 }, op, [], {
    conflictOf: () => null,
    shownQuestion: (question) => question,
  });

  expect(next.findings[record.id]).toEqual({ ...record, title: 'Updated finding', rev: 2 });
  expect(before.findings[record.id]).toEqual(record);
  expect(next.questions).toBe(before.questions);
  expect(enumerated).toBe(0);
});

it('keeps previous conflict, Deleted and live buckets intact when resolving and purging', () => {
  const before = initialState();
  before.conflicts.q = { id: 'q', dealId: 'deal' } as typeof before.conflicts[string];
  before.tombstones.deleted = { id: 'deleted', dealId: 'deal' } as typeof before.tombstones[string];
  before.questions.q = { id: 'q', dealId: 'deal' } as typeof before.questions[string];
  before.findings.other = { id: 'other', dealId: 'another' } as Finding;
  const original = structuredClone(before);
  const op: Operation = {
    id: 'op_2', command: 'DeleteDeal', input: {}, targets: ['deal'],
    state: 'succeeded', startedAt: '2026-11-12T09:00:00.000Z',
  };
  const plan: Plan = {
    upserts: [], audit: [], purgeDeal: 'deal', removes: [{ id: 'q', kind: 'question', rev: 1, resolves: ['version'] }],
  };
  const next = applyTarget(before, plan, {}, op, [], {
    conflictOf: () => null,
    shownQuestion: (question) => question,
  });

  expect(next.conflicts).toEqual({});
  expect(next.tombstones).toEqual({});
  expect(next.questions).toEqual({});
  expect(next.findings.other).toBe(before.findings.other);
  expect(before).toEqual(original);
  expect(next.deals).toBe(before.deals);
  expect(next.members).toBe(before.members);
  expect(next.firmList).toBe(before.firmList);
});
