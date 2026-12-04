import { expect, it } from 'vitest';
import type { ImportRow } from '../../src/domain/importExport';
import { withImportedCells } from '../../src/domain/importedCells';
import { Question } from '../../src/domain/model';

const cells = {
  number: 'Q012',
  priority: 'Urgent',
  status: 'Pending',
  received: 'yesterday',
  responded: 'soon',
  askedBy: '.',
};

const question = Question.parse({
  id: 'q_01HZZZZZZZZZZZZZZZZ0000000',
  dealId: 'd_01HZZZZZZZZZZZZZZZZ0000000',
  n: 12,
  text: 'Confirm the change of control clause.',
  rev: 0,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
});

const blank: ImportRow = {
  n: null,
  text: question.text,
  askedBy: '',
  received: '',
  workstream: '',
  priority: '',
  response: '',
  respondedBy: '',
  responded: '',
  status: '',
};

it('validates imported cells on a question record', () => {
  expect(Question.safeParse({ ...question, importedCells: { number: 12 } }).success).toBe(false);
  expect(Question.parse({ ...question, importedCells: cells }).importedCells).toEqual(cells);
});

it('keeps unread cells in field order and preserves them when the row is blank', () => {
  const { askedBy, ...raw } = cells;
  const seeded = { ...question, importedCells: { responded: 'earlier', status: 'earlier' } };
  const kept = withImportedCells(seeded, { ...blank, askedBy, cells: raw });
  expect(kept).toEqual({ ...question, importedCells: cells });
  expect(Object.keys(kept.importedCells!)).toEqual(Object.keys(cells));
  const spaces = { number: ' ', priority: '  ', status: '   ', received: ' ', responded: ' ' };
  expect(withImportedCells(kept, { ...blank, askedBy: '   ', cells: spaces })).toEqual(kept);
});

it('removes each stored cell when its incoming value is represented by a question field', () => {
  const kept = { ...question, importedCells: cells };
  const parsed: ImportRow = {
    ...blank,
    cells: { number: '12' },
    priority: 'High',
    status: 'answered',
    received: '2026-11-02',
    responded: '2026-11-03',
    askedBy: 'Firm',
  };
  const cleared = withImportedCells(kept, parsed);
  expect(cleared).not.toHaveProperty('importedCells');
  expect(cleared).toEqual(question);
  expect(kept.importedCells).toEqual(cells);
});
