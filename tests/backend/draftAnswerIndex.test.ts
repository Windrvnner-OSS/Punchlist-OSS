import { expect, test, vi } from 'vitest';
import { Combined } from '../../src/backend/changeLog';
import { CURRENT_SCHEMA } from '../../src/domain/model';

test('earlier draft answers revisit only changed questions and keep their filing order', () => {
  const view = new Combined();
  const ids = Array.from({ length: 2001 }, (_, index) => `q${index}`);
  const change = (seq: number, indexes: number[], state: 'open' | 'closed', base?: number) => {
    view.add({
      v: 1, schema: CURRENT_SCHEMA, pc: 'test', seq, at: new Date(seq).toISOString(), by: 'Test', from: 'Test',
      index: { dealId: 'd1', add: indexes.map((index) => ({ kind: 'question', id: ids[index] })) },
      recs: indexes.map((index) => ({
        kind: 'question', id: ids[index], ver: `test.${seq}.${index}`,
        base: base ? [`test.${base}.${index}`] : [],
        data: {
          id: ids[index], n: index + 1, text: 'Question', response: state === 'closed' ? 'Answer' : '', status: state,
        },
      })),
    });
  };
  change(1, ids.map((_, index) => index), 'open');
  expect(view.draftAnswerIds('d1')).toEqual([]);
  const read = vi.spyOn(view, 'state');
  change(2, [2000, 7], 'closed', 1);
  expect(view.draftAnswerIds('d1')).toEqual(['q7', 'q2000']);
  expect(read.mock.calls.map(([, id]) => id)).toEqual(['q2000', 'q7']);
  read.mockClear();
  change(3, [7], 'open', 2);
  expect(view.draftAnswerIds('d1')).toEqual(['q2000']);
  expect(read.mock.calls.map(([, id]) => id)).toEqual(['q7']);
  read.mockClear();
  expect(view.draftAnswerIds('d1')).toEqual(['q2000']);
  expect(read).not.toHaveBeenCalled();
});
