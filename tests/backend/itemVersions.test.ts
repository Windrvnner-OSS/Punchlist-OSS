import { describe, it, expect } from 'vitest';
import { itemId } from '../../src/domain/checklist';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { Combined, type Line, type RecChange } from '../../src/backend/changeLog';

// Item wording, sources and section are bookkeeping. Turning an item off or marking it changes its content.
// Compare heads in every delivery order.
const at = (s: number) => `2026-11-14T10:00:${String(s).padStart(2, '0')}.000Z`;
const line = (pc: string, seq: number, s: number, recs: RecChange[]): Line => ({ v: 1, pc, seq, at: at(s), by: pc, from: pc, recs });
const ID = itemId('d1', 'Insurance is in place');
const item = (ver: string, base: string[], data: Record<string, unknown>): RecChange => ({ kind: 'item', id: ID, ver, base, data: { id: ID, dealId: 'd1', text: 'Insurance is in place', off: false, from: [{ layer: 'broad', value: '' }], ...data } });
function orders<T>(xs: T[]): T[][] { if (xs.length <= 1) return [xs]; return xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r])); }
const heads = (lines: Line[]) => { const c = new Combined(); for (const l of lines) c.add(l); return c.state('item', ID).heads.map((h) => (h.data as any).off); };
const everyOrder = (lines: Line[]) => { const want = JSON.stringify(heads(lines)); for (const o of orders(lines)) expect(JSON.stringify(heads(o))).toBe(want); return JSON.parse(want); };

describe('versions of a checklist item', () => {
  const start = line('A', 1, 1, [item('A.1', [], {})]);
  it('two PCs adding it with different case and sources are one version', () => {
    expect(everyOrder([start, line('B', 1, 2, [item('B.1', [], { text: 'INSURANCE is in place.', from: [{ layer: 'deal', value: '' }] })])])).toEqual([false]);
  });
  it('a write of bookkeeping alone folds into a concurrent turn-off', () => {
    expect(everyOrder([start, line('A', 2, 3, [item('A.2', ['A.1'], { off: true })]), line('B', 1, 4, [item('B.1', ['A.1'], { section: 'Insurance' })])])).toEqual([true]);
  });
  it('off on one PC and off then on again on another are two versions', () => {
    expect(everyOrder([start, line('A', 2, 3, [item('A.2', ['A.1'], { off: true })]), line('B', 1, 4, [item('B.1', ['A.1'], { off: true })]), line('B', 2, 5, [item('B.2', ['B.1'], { off: false })])]).sort()).toEqual([false, true]);
  });
  it('other kinds keep every difference', () => {
    const c = new Combined(); c.add(line('A', 1, 1, [{ kind: 'question', id: 'q1', ver: 'A.1', base: [], data: { id: 'q1', text: 'a' } }])); c.add(line('A', 2, 2, [{ kind: 'question', id: 'q1', ver: 'A.2', base: ['A.1'], data: { id: 'q1', text: 'b' } }])); c.add(line('B', 1, 3, [{ kind: 'question', id: 'q1', ver: 'B.1', base: ['A.1'], data: { id: 'q1', text: 'a', note: 'x' } }]));
    expect(c.state('question', 'q1').heads.length).toBe(2);
  });
});

describe('versions of the firm’s list', () => {
  // a list is a record of its own: only its items say anything; the name as typed, the file, its date, and who
  // brought it in and when are bookkeeping
  const L = 'l_0123456789abcdef01234567';
  const items = portfolioQuestions().map((text) => ({ text }));
  const list = (pc: string, time: number, orderedItems: typeof items, file: string) => ({
    id: L, layer: 'sector', name: pc === 'A' ? 'Storage' : 'storage',
    items: orderedItems, by: pc, at: at(time), file, fileDate: '',
  });
  const first = list('A', 1, items, 'Storage.xlsx');
  const replaceTail = [...items.slice(0, -1), { text: 'Confirm the fire remediation escrow is funded.' }];
  const middle = 1200;
  const last = items.length - 1;
  const reordered = [...items];
  [reordered[middle], reordered[last]] = [items[last], items[middle]];

  it.each([
    ['identical list with different metadata', items, false],
    ['tail replacement', replaceTail, true],
    ['middle and tail reordered', reordered, true],
  ] as const)('preserves exact deal-scale list heads for %s across two PCs', (_label, ordered, conflicts) => {
    const second = list('B', 2, ordered, 'Revised storage.xlsx');
    const events = [
      line('A', 1, 1, [{ kind: 'firmList', id: L, ver: 'A.1', base: [], data: first }]),
      line('B', 1, 2, [{ kind: 'firmList', id: L, ver: 'B.1', base: [], data: second }]),
    ];
    const expected = [
      { ver: 'A.1', data: first },
      ...(conflicts ? [{ ver: 'B.1', data: second }] : []),
    ];
    for (const journal of orders(events)) {
      const replica = new Combined();
      for (const event of journal) replica.add(event);
      expect(replica.state('firmList', L).heads.map(({ ver, data }) => ({ ver, data }))).toEqual(expected);
    }
  });
});

describe('replaying item resolution writes', () => {
  const resolution = { status: 'resolved', source: { kind: 'note', text: 'Confirmed' } };
  const start = line('A', 1, 1, [item('A.1', [], {})]);
  const mark = line('A', 2, 2, [item('A.2', ['A.1'], { resolution })]);

  function expectHeads(lines: Line[], versions: string[]) {
    for (const order of orders(lines)) {
      const combined = new Combined();
      for (const entry of order) combined.add(entry);
      expect(combined.state('item', ID).heads.map(({ ver }) => ver).sort()).toEqual(versions);
    }
  }

  it('keeps the mark over an equivalent independent re-creation', () => {
    expectHeads([start, mark, line('B', 1, 3, [item('B.1', [], {})])], ['A.2']);
  });

  it('keeps a marked descendant after a bookkeeping edit and an equivalent re-creation', () => {
    const regroup = line('A', 3, 3, [item('A.3', ['A.2'], { resolution, section: 'Insurance' })]);
    const recreate = line('B', 1, 4, [item('B.1', [], {})]);
    expectHeads([start, mark, regroup, recreate], ['A.3']);
  });

  it('keeps the mark over based bookkeeping', () => {
    expectHeads([start, mark, line('B', 1, 3, [item('B.1', ['A.1'], { section: 'Insurance' })])], ['A.2']);
  });

  it.each([
    { resolution: { status: 'not-resolved', reason: 'Exclusion' } },
    { off: true },
  ])('preserves competing user edits: %j', (edit) => {
    expectHeads([start, mark, line('B', 1, 3, [item('B.1', ['A.1'], edit)])], ['A.2', 'B.1']);
  });

  it('preserves Clear and a concurrent replacement', () => {
    const clear = line('A', 3, 3, [item('A.3', ['A.2'], {})]);
    const replacement = { status: 'not-resolved', reason: 'Exclusion' };
    const replace = line('B', 1, 4, [item('B.1', ['A.2'], { resolution: replacement })]);
    expectHeads([start, mark, clear, replace], ['A.3', 'B.1']);
  });

  it('keeps Clear competing after an independent copy of the unmarked item arrives', () => {
    const recreate = line('C', 1, 0, [item('C.1', [], {})]);
    const clear = line('A', 3, 3, [item('A.3', ['A.2'], {})]);
    const replacement = { status: 'not-resolved', reason: 'Exclusion' };
    const replace = line('B', 1, 4, [item('B.1', ['A.2'], { resolution: replacement })]);
    expectHeads([start, mark, recreate, clear, replace], ['A.3', 'B.1']);
  });

  it('keeps a divergent mark that a later bookkeeping write still carries', () => {
    const regroup = line('A', 3, 3, [item('A.3', ['A.2'], { resolution, section: 'Insurance' })]);
    const replacement = { status: 'not-resolved', reason: 'Exclusion' };
    const replace = line('B', 1, 4, [item('B.1', ['A.1'], { resolution: replacement })]);
    expectHeads([start, mark, regroup, replace], ['A.3', 'B.1']);
  });

  it('keeps Clear competing when older bookkeeping carries the same unmarked content', () => {
    const regroup = line('C', 1, 2, [item('C.1', ['A.1'], { section: 'Insurance' })]);
    const clear = line('A', 3, 3, [item('A.3', ['A.2'], {})]);
    const replacement = { status: 'not-resolved', reason: 'Exclusion' };
    const replace = line('B', 1, 4, [item('B.1', ['A.2'], { resolution: replacement })]);
    expectHeads([start, mark, regroup, clear, replace], ['A.3', 'B.1']);
  });

  it('preserves a copy explicitly written alongside', () => {
    const copy = line('B', 1, 3, [{ ...item('B.1', [], {}), beside: true }]);
    expectHeads([start, mark, copy], ['A.2', 'B.1']);
  });
});
