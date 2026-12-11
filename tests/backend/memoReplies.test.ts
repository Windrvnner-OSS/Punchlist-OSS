// @vitest-environment node
import { expect, it } from 'vitest';
import { memoGrouping, memoRatings } from '../../src/backend/memoReplies';
import { scaleMemoInput } from '../fixtures/memoScale';

it('reads all valid rows independently and records the index and raw value of every invalid row', () => {
  const good = Array.from({ length: 2000 }, (_, index) => ({
    id: `${scaleMemoInput.findings[index % scaleMemoInput.findings.length].id}_${index}`,
    rating: ' lOw ',
    extra: true,
  }));
  const bad = [null, 2, [], {}, { id: 1, rating: 'High' }, { id: 'missing', rating: ['High'] }];
  const rows = good.map((row, index) => index % 20 === 0 ? bad[index / 20 % bad.length] : row);
  const result = memoRatings([...rows, good[1]], new Set(good.map((row) => row.id)));
  expect(result.kept).toHaveLength(1900);
  expect(result.kept[0]).toEqual({ id: good[1].id, rating: 'Low' });
  expect(result.rejected).toHaveLength(101);
  expect(result.rejected[1]).toMatchObject({ index: 20, raw: 2 });
  expect(result.rejected[4].issues).toContain('ratings[80].id');
  expect(result.rejected[100].issues).toContain('ratings[2000].id');
});

it('reports an unshown id even with an invalid rating', () => {
  const reply = memoRatings([{ id: 'missing', rating: 1 }], new Set(['shown']));
  expect(reply.unshown).toEqual(['missing']);
});

it('reports a non-array as one whole-reply rejection', () => {
  const reply = memoRatings({ id: 'shown', rating: 'High' }, new Set(['shown']));
  expect(reply.rejected).toMatchObject([{ index: null, raw: { id: 'shown', rating: 'High' } }]);
});

it('keeps valid group members and reports each rejected member at its position', () => {
  const result = memoGrouping([
    { title: 'Unapproved term', findings: ['known'] },
    { title: 'Partial group', findings: ['another', '', 4] },
  ]);
  expect(result.kept).toEqual([
    { title: 'Unapproved term', findings: ['known'] },
    { title: 'Partial group', findings: ['another'] },
  ]);
  expect(result.rejected).toMatchObject([
    { index: 1, raw: '', issues: expect.stringContaining('risks[1].findings[1]') },
    { index: 1, raw: 4, issues: expect.stringContaining('risks[1].findings[2]') },
  ]);
});


it('reports a non-text risk title at the end of a 501-row model reply without throwing', () => {
  const rows = Array.from({ length: 500 }, (_, index) => {
    const finding = scaleMemoInput.findings[index % scaleMemoInput.findings.length];
    return { title: finding.title, findings: [finding.id] };
  });
  const malformed = { title: ['Approvals outstanding', 42], findings: [rows[0].findings[0]] };
  const result = memoGrouping([...rows, malformed]);
  expect(result.kept).toEqual(rows);
  expect(result.rejected).toEqual([
    { index: 500, raw: malformed, issues: expect.stringContaining('Text list member 2 is not a string') },
  ]);
});
