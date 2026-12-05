import { LAYERS, type Item, type ItemFrom } from '../domain/checklist';
import type { Store } from './store';
import type { ChecklistRow } from '../ports';
import { itemStanding, offFindingCount, type ItemKind, type State } from './state';

/** A turned-off item's pane shows its open findings first, oldest first within each status. */
export function findingsRaisedOnItem(state: State, dealId: string, itemId: string) {
  return Object.values(state.findings)
    .filter((finding) => finding.dealId === dealId && finding.itemId === itemId)
    .sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open')
      || a.createdAt.localeCompare(b.createdAt));
}

/** A gap's recorded searches, each once: the case variants of a search are one, shown with the text and count of
 * its last record, in the order each was first searched (#956). */
export function gapSearches(row: Pick<ChecklistRow, 'searched'>) {
  const byKey = new Map((row.searched ?? []).map((search) => [search.q.toLowerCase(), search]));
  return [...byKey.values()];
}

/** A source citation takes precedence over the documents read for the item. */
export function checklistSourcePreview({ sources, docs }: Pick<ChecklistRow, 'sources' | 'docs'>) {
  if (sources?.length) return { parts: [sources[0].doc, sources[0].loc], more: sources.length - 1 };
  const parts = docs.slice(0, 2).map((doc) => doc.name);
  return { parts, more: docs.length - parts.length };
}

const layerOrder: ItemFrom['layer'][] = [...LAYERS, 'deal'];
const levels = ['list', 'section', 'subsection'] as const;
type ListLevel = typeof levels[number];

interface ListHeading {
  level: ListLevel;
  key: string;
  text: string;
  count: number;
}

/** An item in several layers belongs under the first applicable layer, starting with the general list. */
export function listName(item: Item | undefined) {
  const sources = [...(item?.from ?? [])];
  const from = sources.sort((a, b) => layerOrder.indexOf(a.layer) - layerOrder.indexOf(b.layer))[0];
  if (!from) return 'Other';
  if (from.layer === 'broad') return 'General';
  if (from.layer === 'deal') return 'Added on This Deal';
  return from.value;
}

/** Group by list, section and subsection, in order of first appearance. Items with no source come last. */
function placeRows(state: State, rows: ChecklistRow[]) {
  const groups = new Map<string, { first: number; count: number }>();
  const places = rows.map((row, index) => {
    const item = state.items[row.id];
    const names = [listName(item), item?.section ?? '', item?.subsection ?? ''];
    const keys = names.map((_, depth) => names.slice(0, depth + 1).join('|'));
    const ranks = keys.map((key) => {
      const group = groups.get(key);
      if (group) {
        group.count++;
        return group.first;
      }
      groups.set(key, { first: index, count: 1 });
      return index;
    });
    return { row, names, keys, ranks, last: !item?.from.length };
  });
  places.sort((a, b) => Number(a.last) - Number(b.last) || a.ranks[0] - b.ranks[0]
    || a.ranks[1] - b.ranks[1] || a.ranks[2] - b.ranks[2]);

  return places.map(({ row, names, keys }, index) => {
    const previous = places[index - 1];
    const heads: ListHeading[] = [];
    const groupsForRow: ListHeading[] = [];
    let newGroup = !previous;
    for (const [depth, level] of levels.entries()) {
      const text = names[depth];
      newGroup ||= previous.names[depth] !== text;
      if (depth > 0 && !text) continue;
      const key = keys[depth];
      const count = groups.get(key)!.count;
      const heading = { level, key, text, count };
      groupsForRow.push(heading);
      if (newGroup) heads.push(heading);
    }
    return { row, heads, groups: groupsForRow };
  });
}

type Filter = State['ui']['checklistFilter'];

const rareFilters: Filter[] = ['gone', 'person', 'off'];

export function foldedChecklistFilters(filters: [Filter, string][], folded: boolean) {
  return folded ? filters.filter(([key]) => rareFilters.includes(key)) : [];
}

/** The header's filters split into those drawn in the row and those folded into the menu; the menu button is on
 * when the filter that is on sits in the menu (#1394). */
export function checklistFilterSplit(filters: [Filter, string][], folded: boolean, on: Filter) {
  const inMenu = foldedChecklistFilters(filters, folded);
  const shown = filters.filter(([key]) => !inMenu.some(([foldedKey]) => foldedKey === key));
  return { shown, folded: inMenu, activeFolded: inMenu.some(([key]) => key === on) };
}

const standingOrder: ItemKind[] = ['finding', 'gone', 'gap', 'open', 'person', 'satisfied'];

function uncheckedRow(item: Item): ChecklistRow {
  return { id: item.id, text: item.text, result: 'unchecked', docs: [] };
}

function visibleFilters(counts: Record<Filter, number>) {
  const filters: Filter[] = ['all'];
  if (counts.all > counts.off) {
    for (const kind of standingOrder) {
      if (counts[kind] || kind === 'finding' || kind === 'gap' || kind === 'satisfied') filters.push(kind);
    }
  }
  if (counts.off) filters.push('off');
  return filters;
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
  const kinds = new Map(active.map((row) => [row.id, itemStanding(state, dealId, row).kind]));
  for (const row of active) counts[kinds.get(row.id)!]++;
  const itemOrder = new Map(own.map((item, index) => [item.id, index]));
  return { active, offRows, counts, kinds, itemOrder, filters: visibleFilters(counts) };
}

export type ChecklistHeading = ListHeading | { level: 'standing'; key: string; text: ItemKind; count: number };

/** The rows in the Checklist's order: the deal's own items in their order, with none, by standing. */
export function orderChecklistRows(checklist: ReturnType<typeof checklistRows>, rows: ChecklistRow[]) {
  const { itemOrder, kinds } = checklist;
  if (itemOrder.size) return rows.sort((a, b) => (itemOrder.get(a.id) ?? Infinity) - (itemOrder.get(b.id) ?? Infinity));
  return rows.sort((a, b) => standingOrder.indexOf(kinds.get(a.id)!) - standingOrder.indexOf(kinds.get(b.id)!));
}

/** The rows in the order the Checklist lists them: grouped by list and section when the deal has its own items. */
export function listedChecklistRows(state: State, checklist: ReturnType<typeof checklistRows>, rows: ChecklistRow[]) {
  const ordered = orderChecklistRows(checklist, rows);
  return checklist.itemOrder.size ? placeRows(state, ordered).map(({ row }) => row) : ordered;
}

/** With no deal items, group the ordered rows by standing. A single-status filter supplies its own heading. */
function byStanding(kept: ChecklistRow[], checklist: ReturnType<typeof checklistRows>, on: Filter) {
  const kind = (row: ChecklistRow) => checklist.kinds.get(row.id)!;
  return kept.map((row, index) => {
    const text = kind(row);
    const heading: ChecklistHeading = { level: 'standing', key: text, text, count: checklist.counts[text] };
    const groups = on === 'all' ? [heading] : [];
    const heads = !index || text !== kind(kept[index - 1]) ? groups : [];
    return { row, groups, heads };
  });
}

/** Keep the selected row in view even when it belongs to another filter. Filter badges count matching rows only. */
export function checklistView(state: State, dealId: string) {
  const checklist = checklistRows(state, dealId);
  const { active, offRows, kinds, counts, itemOrder, filters } = checklist;
  const { checklistFilter, selectedChecklist } = state.ui;
  const on = filters.includes(checklistFilter) ? checklistFilter : 'all';
  const kept = [...active, ...offRows].filter((row) =>
    on === 'all' || row.id === selectedChecklist || (kinds.get(row.id) ?? 'off') === on);
  const byList = itemOrder.size > 0;
  const ordered = orderChecklistRows(checklist, kept);
  const shown: { row: ChecklistRow; groups: ChecklistHeading[]; heads: ChecklistHeading[] }[] = byList
    ? placeRows(state, ordered)
    : byStanding(ordered, checklist, on);
  const selected = kept.find((row) => row.id === selectedChecklist);
  const offIds = new Set(offRows.map((row) => row.id));
  const grouped = byList || on === 'all';
  const flaggedAbove = !byList && (on === 'all' || on === 'finding');
  return { counts, filters, on, shown, selected, grouped, flaggedAbove, offIds,
    offOpen: offFindingCount(state, dealId) };
}

/** Leaving Turned off clears it only where the Checklist is mounted, even while a read is still pending. */
export function settleChecklistFilter(store: Store) {
  function active(state: State) {
    const route = state.ui.route;
    return state.boot.stage === 'ready' && state.ui.checklistFilter === 'off' && route.name === 'checklist'
      && state.deals[route.dealId] ? route.dealId : undefined;
  }
  store.subscribe((state) => {
    if (!active(state)) return;
    queueMicrotask(() => {
      const latest = store.get();
      const id = active(latest);
      if (!id || Object.values(latest.items).some((item) => item.dealId === id && item.off)) return;
      store.ui({ checklistFilter: 'all' });
    });
  });
}
