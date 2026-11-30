// @vitest-environment node
// Which search row is first, expanded or selected (#1405).
import { describe, expect, it } from 'vitest';
import {
  expandedRow, firstHitRow, selectedRow, searchItemKey, searchItemsOf, type Hit, type HitGroup,
} from '../../src/app/search';

const hit = (kind: Hit['kind'], i: number) => ({ kind, hash: `h${i}`, key: `${kind}${i}` }) as unknown as Hit;
const group = (kind: Hit['kind'], hits: number, more = 0) =>
  ({ kind, label: kind, hits: Array.from({ length: hits }, (_, i) => hit(kind, i)), more }) as HitGroup;

describe('search rows', () => {
  const items = (groups: HitGroup[]) => groups.flatMap(searchItemsOf);
  it('puts a group\'s Show More first', () => {
    const rows = searchItemsOf(group('item', 2, 7));
    expect(rows.map((row) => ('more' in row ? 'more' : 'hit'))).toEqual(['more', 'hit', 'hit']);
    expect(searchItemsOf(group('item', 2)).length).toBe(2);
  });
  it('opens the first result, never a Show More above it', () => {
    expect(firstHitRow([])).toBe(0);
    expect(firstHitRow(items([group('item', 0, 5)]))).toBe(0);
    expect(firstHitRow(items([group('item', 3, 5)]))).toBe(1);
    expect(firstHitRow(items([group('item', 2000)]))).toBe(0);
  });
  it('finds the row of a selected key', () => {
    const rows = items([group('deal', 1), group('item', 2000, 50)]);
    expect(selectedRow(rows, null)).toBe(-1);
    expect(selectedRow(rows, 'nothing')).toBe(-1);
    expect(selectedRow(rows, searchItemKey(rows[1000]))).toBe(1000);
    expect(selectedRow(rows, 'more:item')).toBe(1);
  });
  it('finds the first revealed hit of an expanded group', () => {
    const rows = items([group('deal', 1), group('item', 2000, 50)]);
    expect(expandedRow(rows, { kind: 'item', offset: 5 })).toBe(1 + 1 + 5);
    expect(expandedRow(rows, { kind: 'item', offset: 0 })).toBe(2);
    expect(expandedRow(rows, { kind: 'item', offset: 2000 })).toBe(-1);
    expect(expandedRow(rows, { kind: 'finding', offset: 0 })).toBe(-1);
    expect(expandedRow([], { kind: 'item', offset: 0 })).toBe(-1);
  });
});
