import { expect, it } from 'vitest';
import { applyTarget } from '../../src/app/applyTarget';
import type { Plan } from '../../src/app/command';
import { initialState } from '../../src/app/state';
import { conflictOf } from '../../src/app/storeRecords';
import { Operation, Question } from '../../src/domain/model';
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
