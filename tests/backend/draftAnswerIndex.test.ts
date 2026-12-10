import { expect, test, vi } from 'vitest';
import { Combined } from '../../src/backend/changeLog';
import { CURRENT_SCHEMA } from '../../src/domain/model';
import { dealQuestionRows } from '../fixtures/dealQuestionRows';

const rows = dealQuestionRows(2001).map((row) => ({ ...row, id: `question-${row.number}` }));
const range = (start: number, end: number) => rows.slice(start, end);
type Row = (typeof rows)[number];

function change(view: Combined, seq: number, changed: Row[], answered: ReadonlySet<string>, base?: number) {
  view.add({
    v: 1, schema: CURRENT_SCHEMA, pc: 'test', seq, at: new Date(seq).toISOString(), by: 'Test', from: 'Test',
    index: { dealId: 'd1', add: changed.map(({ id }) => ({ kind: 'question', id })) },
    recs: changed.map(({ id, number, text, response, workstream }) => ({
      kind: 'question', id, ver: `test.${seq}.${number}`, base: base ? [`test.${base}.${number}`] : [],
      data: {
        id, n: number, text, workstream, response: answered.has(id) ? response : '',
        status: answered.has(id) ? 'closed' : 'open',
      },
    })),
  });
}

const idsOf = (records: Row[]) => records.map(({ id }) => id);

test('earlier draft answers revisit only changed questions and keep their filing order', () => {
  expect(rows).toHaveLength(2001);
  expect(new Set(rows.map(({ text }) => text)).size).toBe(2001);
  expect(new Set(rows.map(({ response }) => response)).size).toBe(2001);
  expect(new Set(rows.map(({ workstream }) => workstream)).size).toBeGreaterThan(1);
  const view = new Combined();
  change(view, 1, rows, new Set());
  expect(view.draftAnswerIds('d1')).toEqual([]);
  const read = vi.spyOn(view, 'state');
  const added = [...range(1500, 1560), ...range(30, 90)];
  change(view, 2, added, new Set(idsOf(added)), 1);
  expect(view.draftAnswerIds('d1')).toEqual(idsOf([...range(30, 90), ...range(1500, 1560)]));
  expect(read.mock.calls.map(([, id]) => id)).toEqual(idsOf(added));
  read.mockClear();

  const updated = range(1500, 1530).map((row) => ({ ...row, response: `Superseded schedule. ${row.response}` }));
  const changed = [...updated, ...range(30, 60)];
  change(view, 3, changed, new Set(idsOf(updated)), 2);
  const remaining = idsOf([...range(60, 90), ...range(1500, 1560)]);
  expect(view.draftAnswerIds('d1')).toEqual(remaining);
  expect(read.mock.calls.map(([, id]) => id)).toEqual(idsOf(changed));
  read.mockClear();
  expect(view.draftAnswerIds('d1')).toEqual(remaining);
  expect(read).not.toHaveBeenCalled();
});
