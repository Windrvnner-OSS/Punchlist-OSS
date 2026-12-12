import { expect, it } from 'vitest';
import { Combined, type Line } from '../../src/backend/changeLog';

function edit(seq: number, base: string[]): Line {
  return {
    v: 1, pc: 'peer', seq, at: '2026-12-01T00:00:00Z', by: 'peer', from: 'office',
    recs: [{ kind: 'question', id: 'q1', ver: 'v' + seq, base, data: { text: 'one' } }],
  };
}

it('traces 5,000 held edits to one missing version and releases the whole chain', () => {
  const changes = new Combined();
  for (let i = 5001; i >= 2; i--) changes.add(edit(i, ['v' + (i - 1)]));
  expect(changes.waiting().map((entry) => entry.missing)).toEqual(Array(5000).fill(['v1']));
  changes.add(edit(1, []));
  expect(changes.waiting()).toEqual([]);
  expect(changes.state('question', 'q1').tips).toEqual(['v5001']);
});

it('reports direct waits in a closed cycle and external roots through a cycle', () => {
  const changes = new Combined();
  changes.add(edit(1, ['v2', 'v3']));
  changes.add(edit(2, ['v1']));
  expect(changes.waiting().map((entry) => entry.missing)).toEqual([['v3'], ['v3']]);
  changes.add(edit(3, []));
  expect(changes.waiting().map((entry) => entry.missing)).toEqual([['v2'], ['v1']]);
});

it('keeps the deeper equal question after 10,000 edits', () => {
  const changes = new Combined();
  changes.add(edit(1, []));
  changes.add(edit(2, []));
  for (let i = 3; i <= 10002; i++) changes.add(edit(i, ['v' + (i - 1)]));
  expect(changes.state('question', 'q1').heads.map((head) => head.ver)).toEqual(['v10002']);
});
