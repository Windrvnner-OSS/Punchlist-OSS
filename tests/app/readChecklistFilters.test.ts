// ChecklistStanding: the screen's filters, standing kinds, order and counts, paged (step 3 of the CLI plan).
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it } from 'vitest';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { ListOfferedItems } from '../../src/app/actions/readItems';
import { bringIn } from '../../src/app/checklistImport';
import { AddDealItems } from '../../src/app/commands/checklist';
import { ok } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { emptyDeal, make } from './dealKit';

const RESULTS = ['satisfied', 'finding', 'gap', 'unsettled', 'unchecked'] as const;
const ROWS = 2000;
const WORDING = portfolioQuestions().slice(0, ROWS);

/** 2,000 checked items: findings of four kinds (open, closed by a person, deleted, in two versions), gaps, the rest. */
async function deal() {
  const rows: ChecklistRow[] = Array.from({ length: ROWS }, (_, index) => ({
    id: `item_${index}`,
    text: WORDING[index],
    result: RESULTS[index % RESULTS.length],
    docs: [],
    ...(index % RESULTS.length === 1 ? { findingId: `f_${index}` } : {}),
  }));
  const made = make({ ai: { checklist: async () => ok(rows) } });
  const dealId = await emptyDeal(made);
  await made.store.loadDeal(dealId);
  const state = made.store.get();
  rows.filter((row) => row.findingId).forEach((row, index) => {
    const id = row.findingId!;
    if (index % 4 === 3) {
      state.tombstones[id] = { kind: 'finding', dealId, id, title: row.text, at: '2026-11-02', actor: 'Pat' } as never;
      return;
    }
    state.findings[id] = { id, dealId, status: index % 4 === 1 ? 'closed' : 'open', title: row.text } as never;
    if (index % 4 === 2) state.conflicts[id] = { kind: 'finding', versions: [{}, {}] } as never;
  });
  return { made, dealId, rows };
}

async function collect(made: ReturnType<typeof make>, dealId: string, filter?: string) {
  const read = (page: number) =>
    ChecklistStanding.run(made.store, ChecklistStanding.input.parse({ dealId, filter, page }));
  const first = await read(1);
  if (!first.ok) throw chained(first.error.message, first.error);
  const items = [...first.value.items];
  for (let page = 2; page <= first.value.pages; page++) {
    const next = await read(page);
    if (next.ok) items.push(...next.value.items);
  }
  return { items, counts: first.value.counts, total: first.value.total };
}

describe('ChecklistStanding filters', () => {
  it('lists every item with its standing and counts them by standing', async () => {
    const { made, dealId } = await deal();
    const all = await collect(made, dealId);
    expect(all.total).toBe(ROWS);
    expect(all.counts.all).toBe(ROWS);
    expect(all.counts.finding + all.counts.person + all.counts.gone + all.counts.gap + all.counts.open
      + all.counts.satisfied).toBe(ROWS);
    expect(all.counts.person).toBeGreaterThan(0);
    expect(all.counts.gone).toBeGreaterThan(0);
  });

  it('filters by one standing, and a finding in two versions stays flagged', async () => {
    const { made, dealId } = await deal();
    const flagged = await collect(made, dealId, 'finding');
    expect(flagged.items.every((row) => row.standing === 'finding')).toBe(true);
    expect(flagged.items.some((row) => row.versions === 2)).toBe(true);
    const person = await collect(made, dealId, 'person');
    expect(person.items.every((row) => row.standing === 'person' && row.finding?.status === 'closed')).toBe(true);
  });

  it('gives a deleted finding its tombstone so it can be restored', async () => {
    const { made, dealId } = await deal();
    const gone = await collect(made, dealId, 'gone');
    expect(gone.total).toBe(gone.counts.gone);
    expect(gone.items.every((row) => row.gone?.kind === 'finding' && row.gone.id === row.findingId)).toBe(true);
  });

  it('lists turned-off items under off and leaves them out of the other standings', async () => {
    const { made, dealId } = await deal();
    const added = await made.store.dispatch(AddDealItems, {
      dealId, items: [{ text: 'Own item', from: [{ layer: 'deal' as const, value: '' }] }],
    });
    expectOk(added);
    const own = Object.values(made.store.get().items).find((item) => item.text === 'Own item')!;
    own.off = true;
    const off = await collect(made, dealId, 'off');
    expect(off.items.map((row) => row.id)).toEqual([own.id]);
    expect((await collect(made, dealId, 'all')).counts.off).toBe(1);
  });
});

describe('ListOfferedItems', () => {
  it('lists the firm items the deal lacks, and none once they are added', async () => {
    const made = make();
    await made.store.boot();
    const broad = { layer: 'broad' as const, name: '', file: 'list.xlsx', fileDate: '' };
    const texts = Array.from({ length: 50 }, (_, index) => `Offered ${index}`);
    const items = (count: number) => texts.slice(0, count).map((text) => ({ text }));
    const brought = (count: number) => bringIn(made.store, { ...broad, items: items(count) });
    expectOk(await brought(40));
    const dealId = await emptyDeal(made);
    await made.store.loadDeal(dealId);
    expectOk(await brought(50));
    // a deal on another PC has not taken the ten new items in yet: here, the deal lacks those ten
    const lacking = Object.values(made.store.get().items).filter((item) => texts.slice(40).includes(item.text));
    for (const item of lacking) delete made.store.get().items[item.id];
    const read = () => ListOfferedItems.run(made.store, ListOfferedItems.input.parse({ deal: dealId }));
    const before = await read();
    expect(before.ok && before.value.total).toBe(10);
    if (!before.ok) return;
    for (const item of lacking.slice(0, 4)) made.store.get().items[item.id] = item;
    const after = await read();
    expect(after.ok && after.value.total).toBe(6);
  });

  it('groups items of one section together, as the Checklist screen does, before it pages', async () => {
    const rows: ChecklistRow[] = ['A', 'B', 'C'].map((id) => (
      { id, text: `Item ${id}`, result: 'satisfied', docs: [] }
    ));
    const made = make({ ai: { checklist: async () => ok(rows) } });
    const dealId = await emptyDeal(made);
    await made.store.loadDeal(dealId);
    const sections = { A: 'Legal', B: 'Tax', C: 'Legal' };
    for (const row of rows) {
      const section = sections[row.id as keyof typeof sections];
      const from = [{ layer: 'broad', value: 'x' }];
      made.store.get().items[row.id] = { id: row.id, dealId, text: row.text, section, subsection: '', from } as never;
    }
    const result = await ChecklistStanding.run(made.store, ChecklistStanding.input.parse({ dealId }));
    expect(result.ok && result.value.items.map((row) => row.id)).toEqual(['A', 'C', 'B']);
  });
});
