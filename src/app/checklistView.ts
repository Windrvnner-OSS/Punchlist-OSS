import { LAYER_NAMES, LAYERS, type Item, type ItemFrom } from '../domain/checklist';
import type { ChecklistRow } from '../ports';
import { openFindingsByItem } from './itemStanding';
import { itemStanding, type ItemKind, type State } from './state';

const layerOrder: ItemFrom['layer'][] = [...LAYERS, 'deal'];

/** An item in several layers belongs under the first applicable layer, starting with the general list. */
function firstListSource(item: Item | undefined) {
  const sources = [...(item?.from ?? [])];
  return sources.sort((a, b) => layerOrder.indexOf(a.layer) - layerOrder.indexOf(b.layer))[0];
}

function listLabel(from: ItemFrom | undefined) {
  if (!from) return 'Other';
  if (from.layer === 'broad') return LAYER_NAMES.broad.one;
  if (from.layer === 'deal') return 'Added on This Deal';
  return from.value;
}

export function listName(item: Item | undefined) {
  return listLabel(firstListSource(item));
}

/** Group by list, section and subsection, in order of first appearance. Items with no source come last. */
function placeRows(state: State, rows: ChecklistRow[]) {
  const firstInGroup = new Map<string, number>();
  const places = rows.map((row, index) => {
    const item = state.items[row.id];
    const from = firstListSource(item);
    const names = [[from?.layer, listLabel(from)], item?.section ?? '', item?.subsection ?? ''];
    // #839: Keep same-named layers and literal separators distinct from path boundaries.
    const keys = names.map((_, depth) => JSON.stringify(names.slice(0, depth + 1)));
    const ranks = keys.map((key) => {
      const first = firstInGroup.get(key);
      if (first !== undefined) return first;
      firstInGroup.set(key, index);
      return index;
    });
    return { row, ranks, last: !from };
  });
  places.sort((a, b) => Number(a.last) - Number(b.last) || a.ranks[0] - b.ranks[0]
    || a.ranks[1] - b.ranks[1] || a.ranks[2] - b.ranks[2]);

  return places.map(({ row }) => row);
}

type Filter = ItemKind | 'all' | 'off';

const standingOrder: ItemKind[] = ['finding', 'gone', 'gap', 'open', 'person', 'satisfied'];

function uncheckedRow(item: Item): ChecklistRow {
  return { id: item.id, text: item.text, result: 'unchecked', docs: [] };
}

/** A completed read can be behind the deal's own list. Include new items immediately and drop stale results for
 * turned-off items. While loading or after a failed read, only the turned-off items are known. */
export const checklistRows = (state: State, dealId: string) => checklistRowsOf(state, dealId, state.checklists[dealId]);

/** The same for a read of the checklist (`checked`) the caller holds, which need not be the one the state keeps. */
export function checklistRowsOf(state: State, dealId: string, checked: State['checklists'][string] | undefined) {
  const own = Object.values(state.items).filter((item) => item.dealId === dealId);
  const active = Array.isArray(checked) ? checked.filter((row) => !state.items[row.id]?.off) : [];
  const seen = new Set(active.map((row) => row.id));
  const offRows: ChecklistRow[] = [];
  for (const item of own) {
    if (item.off) offRows.push(uncheckedRow(item));
    else if (Array.isArray(checked) && !seen.has(item.id)) active.push(uncheckedRow(item));
  }
  const counts: Record<Filter, number> = {
    all: active.length + offRows.length, finding: 0, gone: 0, gap: 0, open: 0, person: 0, satisfied: 0,
    off: offRows.length,
  };
  const flags = openFindingsByItem(state, dealId);
  const standings = new Map(active.map((row) => [row.id, itemStanding(state, dealId, row, flags)]));
  const kinds = new Map(active.map((row) => [row.id, standings.get(row.id)!.kind]));
  for (const row of active) counts[kinds.get(row.id)!]++;
  const itemOrder = new Map(own.map((item, index) => [item.id, index]));
  return { active, offRows, counts, kinds, standings, itemOrder };
}

/** The rows in the Checklist's order: the deal's own items in their order, with none, by standing. */
function orderChecklistRows(checklist: ReturnType<typeof checklistRows>, rows: ChecklistRow[]) {
  const { itemOrder, kinds } = checklist;
  if (itemOrder.size) return rows.sort((a, b) => (itemOrder.get(a.id) ?? Infinity) - (itemOrder.get(b.id) ?? Infinity));
  return rows.sort((a, b) => standingOrder.indexOf(kinds.get(a.id)!) - standingOrder.indexOf(kinds.get(b.id)!));
}

/** The rows in the order the Checklist lists them: grouped by list and section when the deal has its own items. */
export function listedChecklistRows(state: State, checklist: ReturnType<typeof checklistRows>, rows: ChecklistRow[]) {
  const ordered = orderChecklistRows(checklist, rows);
  return checklist.itemOrder.size ? placeRows(state, ordered) : ordered;
}
