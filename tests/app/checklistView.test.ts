// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistRows, listedChecklistRows } from '../../src/app/checklistView';
import { initialState } from '../../src/app/state';
import { itemId, type Item } from '../../src/domain/checklist';
import type { ChecklistRow } from '../../src/ports';
import { scaleMemoInput } from '../fixtures/memoScale';
import { ITEMS } from '../fixtures/pastedList';

const deal = scaleMemoInput.deal;
const otherDeal = 'd_01HYYYYYYYYYYYYYYYYYYYYYYY';
const sites = ['north site', 'south site', 'east site', 'west site', 'central site', 'coastal site'];
const facilities = ['solar array', 'battery yard', 'substation'];
const items = sites.flatMap((site) => facilities.flatMap((facility) => ITEMS.map(({ t, s, sub }): Item => {
  const text = `${site}, ${facility}: ${t}`;
  return {
    id: itemId(deal.id, text), dealId: deal.id, text, section: s, subsection: sub,
    from: [{ layer: 'broad', value: '' }],
    createdAt: deal.createdAt, updatedAt: deal.updatedAt, rev: 1, normV: 1, off: false,
  };
})));
const [stale, offUnseen, added, gap, flagged, resolved, deleted, unsettled] = items;
const [openFinding, closedFinding, goneFinding] = scaleMemoInput.findings;
const legacy: ChecklistRow = {
  id: 'legacy', text: 'Executed intercreditor agreement and all amendments', result: 'gap', docs: [],
};

function checkedRow(item: Item): ChecklistRow {
  const row: ChecklistRow = { id: item.id, text: item.text, result: 'satisfied', docs: [] };
  if (item === stale || item === flagged) return { ...row, result: 'finding', findingId: openFinding.id };
  if (item === resolved) return { ...row, result: 'finding', findingId: closedFinding.id };
  if (item === deleted) return { ...row, result: 'finding', findingId: goneFinding.id };
  if (item === gap) return { ...row, result: 'gap', need: 'Signed agreement' };
  if (item === unsettled) return { ...row, result: 'unsettled' };
  return row;
}

function checklistDeal() {
  const state = initialState();
  state.deals[deal.id] = deal;
  state.dealLoad[deal.id] = 'loaded';
  for (const item of items) state.items[item.id] = { ...item, off: item === stale || item === offUnseen };
  const foreign = { ...added, id: itemId(otherDeal, added.text), dealId: otherDeal, off: true };
  state.items[foreign.id] = foreign;
  const checked = items.filter((item) => item !== offUnseen && item !== added).map(checkedRow);
  state.checklists = { [deal.id]: [legacy, ...checked.reverse()], [otherDeal]: [checkedRow(foreign)] };
  state.findings[openFinding.id] = { ...openFinding, itemId: flagged.id, status: 'open' };
  state.findings[closedFinding.id] = { ...closedFinding, itemId: resolved.id, status: 'closed' };
  state.tombstones[goneFinding.id] = {
    id: goneFinding.id, title: goneFinding.title, snapshot: goneFinding, at: deal.updatedAt,
    actor: 'reviewer', dealId: deal.id, kind: 'finding',
  };
  return state;
}

it('replaces stale results for off items and lists newly added items after the check is read', () => {
  const state = checklistDeal();
  const { active, offRows, counts } = checklistRows(state, deal.id);
  const shown = [...active, ...offRows];
  expect(items.length).toBeGreaterThan(2000);
  expect(counts.all).toBe(items.length + 1);
  expect(new Set(shown.map(({ id }) => id))).toEqual(new Set([...items.map((item) => item.id), legacy.id]));
  expect(offRows.map(({ id }) => id)).toEqual([stale.id, offUnseen.id]);
  for (const item of [stale, offUnseen, added]) {
    expect(shown.find(({ id }) => id === item.id))
      .toEqual({ id: item.id, text: item.text, result: 'unchecked', docs: [] });
  }
  expect(shown.find(({ id }) => id === gap.id)).toEqual(checkedRow(gap));
  for (const checklists of [{}, { [deal.id]: 'failed' as const }]) {
    const waiting = checklistRows({ ...state, checklists }, deal.id);
    expect(waiting.active).toEqual([]);
    expect(waiting.offRows.map(({ id }) => id)).toEqual([stale.id, offUnseen.id]);
  }
});

it('counts every standing without mixing off, new, or checked items', () => {
  const { counts, kinds, offRows } = checklistRows(checklistDeal(), deal.id);
  expect(counts).toEqual({
    all: items.length + 1, finding: 1, gone: 1, gap: 2, open: 2, person: 1, satisfied: items.length - 8, off: 2,
  });
  expect(kinds.get(flagged.id)).toBe('finding');
  expect(kinds.get(deleted.id)).toBe('gone');
  expect(kinds.get(resolved.id)).toBe('person');
  expect(kinds.get(added.id)).toBe('open');
  expect(offRows.map(({ id }) => id)).toEqual([stale.id, offUnseen.id]);
});

it('puts each list, section and subsection in first-item order', () => {
  const state = checklistDeal();
  // An item left without a source comes before the named lists in the deal's records.
  const unsourced = items[8];
  state.items = { [unsourced.id]: state.items[unsourced.id], ...state.items };
  state.items[unsourced.id].from = [];
  const product = { layer: 'product', value: 'Construction finance' } as const;
  const sector = { layer: 'sector', value: 'Energy' } as const;
  const technology = { layer: 'technology', value: 'Storage' } as const;
  const onDeal = { layer: 'deal', value: '' } as const;
  state.items[offUnseen.id].from = [sector, { layer: 'broad', value: '' }];
  state.items[added.id].from = [technology, sector];
  state.items[gap.id].from = [onDeal];
  state.items[flagged.id].from = [onDeal, technology];
  for (const [item, section, subsection] of [
    [stale, 'Execution', 'Consents'], [resolved, 'Conditions', ''], [deleted, 'Execution', 'Waivers'],
    [unsettled, 'Execution', 'Consents'],
  ] as const) {
    Object.assign(state.items[item.id], { from: [sector, product], section, subsection });
  }
  const checklist = checklistRows(state, deal.id);
  const rows = listedChecklistRows(state, checklist, [...checklist.active, ...checklist.offRows]);
  expect(rows.slice(0, 4).map(({ id }) => id)).toEqual([stale.id, unsettled.id, deleted.id, resolved.id]);
  expect(rows.slice(-2).map(({ id }) => id)).toEqual([unsourced.id, legacy.id]);
});

it('orders rows without item records by standing, keeping check order within each standing', () => {
  const state = checklistDeal();
  state.items = {};
  const checklist = checklistRows(state, deal.id);
  const rows = listedChecklistRows(state, checklist, [...checklist.active]);
  expect(rows.slice(0, 5).map(({ id }) => id)).toEqual([flagged.id, stale.id, deleted.id, legacy.id, gap.id]);
});

it('keeps section names containing pipes distinct from section and subsection paths at deal scale', () => {
  const state = checklistDeal();
  const groups = [
    [added, 'Security', 'Consents'],
    [gap, 'Conditions', ''],
    [flagged, 'Security|Consents', ''],
  ] as const;
  for (const [item, section, subsection] of groups) {
    Object.assign(state.items[item.id], { section, subsection });
  }
  const checklist = checklistRows(state, deal.id);
  const rows = listedChecklistRows(state, checklist, [...checklist.active, ...checklist.offRows]);
  const ids = groups.map(([{ id }]) => id);
  expect(rows.length).toBeGreaterThan(2000);
  expect(rows.filter(({ id }) => ids.includes(id)).map(({ id }) => id)).toEqual(ids);
});

it('keeps first-list order when different layers share a display name', () => {
  const state = checklistDeal();
  state.items[stale.id].from = [{ layer: 'product', value: 'General' }];
  state.items[offUnseen.id].from = [{ layer: 'sector', value: 'Infrastructure' }];
  const checklist = checklistRows(state, deal.id);
  const rows = listedChecklistRows(state, checklist, [...checklist.active, ...checklist.offRows]);
  expect(rows.slice(0, 3).map(({ id }) => id)).toEqual([stale.id, offUnseen.id, added.id]);
});
