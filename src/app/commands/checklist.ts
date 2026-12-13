/**
 * The firm's checklist and each deal's items (linking design, sections 4, 5 and 13).
 *
 * A deal's items are only ever added. Undo of adding them turns them off, and a person can turn any item off and on.
 * Adding items for one deal is one operation; bringing in a list of the firm's is one operation for every deal it adds to.
 * Items are added only to a deal whose records are loaded in this Store: what it holds already has to be known, so that
 * an item it has is never written over (a turned-off item stays off).
 */
import { z } from 'zod';
import { define, type Plan, type PlanCtx, type Upsert } from '../command';
import { DealId } from '../../domain/model';
import { plural } from '../../domain/counts';
import { namesMatch } from '../../domain/names';
import { ok, fail, notFound, rejected, type Result } from '../../domain/result';
import {
  FirmLayerList, type FirmList, ListId, ListRecord, Item, ItemFrom, ItemId, LAYER_NAMES,
  dealLayers, findList, firmOf, itemHeadings, itemId, itemsFor, key, listId, type Layer,
} from '../../domain/checklist';
import { type State, versionsWord } from '../state';
import { conflictLabel } from '../recordLabel';
import { repeatedId } from '../repeatedIds';
import { sameContent } from '../../domain/versions';

const Wanted = z.object({
  text: z.string().describe('The item\'s wording'),
  section: z.string().optional().describe('The section heading it goes under'),
  subsection: z.string().optional().describe('The subsection heading it goes under'),
  workstream: z.string().optional().describe('The workstream the import matched it to'),
  from: z.array(ItemFrom).min(1).describe('The firm lists the item came from'),
});
type Wanted = z.infer<typeof Wanted>;
type ItemUpsert = Upsert & { kind: 'item'; record: Item };

/**
 * The writes that add items to one deal: each wanted item the deal does not hold yet, as a new record filed under the deal.
 * An item it holds already is left exactly as it is, turned off or not.
 */
export function addItems(
  state: Pick<State, 'items'>, dealId: string, wanted: Wanted[], ctx: Pick<PlanCtx, 'at'>,
) {
  const upserts: ItemUpsert[] = [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const w of wanted) {
    const text = w.text; if (!key(text)) continue;
    const id = itemId(dealId, text); if (seen.has(id) || state.items[id]) continue; seen.add(id);
    const rec = Item.parse({
      id, dealId, rev: 0, createdAt: ctx.at, updatedAt: ctx.at, text, normV: 1, from: w.from, ...itemHeadings(w),
      off: false,
    });
    upserts.push({ kind: 'item', record: rec, expectedRev: null }); ids.push(id);
  }
  return { upserts, ids };
}

/** A refusal naming the first item that a list names twice, or null when each is named once (#1739). */
export function repeatedItemRefusal(state: Pick<State, 'items'>, ids: readonly string[]) {
  const id = repeatedId(ids);
  if (id === undefined) return null;
  const text = state.items[id]?.text;
  return rejected(text === undefined ? 'An item is listed twice' : `"${text}" is listed twice`);
}

/**
 * The writes that turn items off or on. An item already as asked is left alone; one this Store does not hold is
 * refused. A caller refuses an item it lists twice first (`repeatedItemRefusal`).
 */
export function setOff(
  state: Pick<State, 'items'>, dealId: string, ids: string[], off: boolean, ctx: Pick<PlanCtx, 'at'>,
  bySwap: ReadonlySet<string> = new Set(),
): Result<{ upserts: Upsert[]; changed: string[] }> {
  const upserts: Upsert[] = []; const changed: string[] = [];
  for (const id of ids) {
    const it = state.items[id];
    if (it?.dealId !== dealId) return fail(notFound('That checklist item is not on this deal', id));
    if (it.off === off) continue;
    // `bySwap` names the items a swap turns off; any other change, off or on, is a person's, so the mark goes
    const { offBySwap: _was, ...rest } = it;
    const record = off && bySwap.has(id) ? { ...rest, off, offBySwap: true, updatedAt: ctx.at } : { ...rest, off, updatedAt: ctx.at };
    upserts.push({ kind: 'item', record, expectedRev: it.rev }); changed.push(id);
  }
  return ok({ upserts, changed });
}

const loaded = (state: State, dealId: string) => state.dealLoad[dealId] === 'loaded';

/** Items added to one deal: "Add them" (the firm's items the deal is missing), or those a new deal starts with. */
export const AddDealItems = define({
  name: 'AddDealItems',
  description: 'Add checklist items from the firm\'s lists to a deal',
  confirms: false,
  /** `fresh`: the deal was created on this PC a moment ago, so it holds no items yet and need not be loaded */
  input: z.object({
    dealId: DealId,
    items: z.array(Wanted).min(1).describe('The items to add'),
    fresh: z.boolean().optional().describe('True when the deal was just created, so it holds no items yet'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    if (!state.deals[input.dealId]) return fail(notFound('Deal not found', input.dealId));
    if (!input.fresh && !loaded(state, input.dealId)) return fail(rejected('This deal is still loading. Try again in a moment'));
    const { upserts, ids } = addItems(state, input.dealId, input.items, ctx);
    if (!ids.length) return fail(rejected('This deal has these items already'));
    return ok({
      dealId: input.dealId, upserts,
      index: { dealId: input.dealId, add: ids.map((id) => ({ kind: 'item' as const, id })) },
      audit: upserts.map(({ record }) => ({
        kind: 'created', recordId: record.id, dealId: input.dealId, text: record.text,
      })),
      // the items a new deal starts with are part of creating it, which has no Undo either
      ...(input.fresh ? {} : {
        inverse: { command: 'SetItemsOff', input: { dealId: input.dealId, off: ids } },
        message: `${plural(ids.length, 'item')} added`,
      }),
    });
  },
});

/** A person turns items off for a deal, or on again. This is also how adding items is undone: they are turned off. */
export const SetItemsOff = define({
  name: 'SetItemsOff',
  description: 'Turn checklist items off for a deal, or on again',
  confirms: false,
  /** `offBySwap`: of `off`, the items a swap had turned off before (an Undo of Turn on), which keep that mark so swapping back turns them on */
  input: z.object({
    dealId: DealId,
    off: z.array(ItemId).default([]).describe('The items to turn off'),
    on: z.array(ItemId).default([]).describe('The items to turn on'),
    offBySwap: z.array(ItemId).optional().describe('Of the items turned off, those a list swap had turned off before'),
  }),
  targets: (_s, i) => [...i.off, ...i.on],
  plan(state, input, ctx) {
    const repeated = repeatedItemRefusal(state, [...input.off, ...input.on]);
    if (repeated) return fail(repeated);
    const a = setOff(state, input.dealId, input.off, true, ctx, new Set(input.offBySwap ?? []));
    if (!a.ok) return a;
    const b = setOff(state, input.dealId, input.on, false, ctx);
    if (!b.ok) return b;
    const upserts = [...a.value.upserts, ...b.value.upserts];
    if (!upserts.length) return ok({ dealId: input.dealId, upserts: [], audit: [] });
    const count = a.value.changed.length + b.value.changed.length;
    const items = plural(count, 'item');
    const label = count === 1 ? 'Item' : items;
    return ok({
      dealId: input.dealId, upserts,
      audit: [...a.value.changed.map((id) => ({ kind: 'edited' as const, recordId: id, dealId: input.dealId, field: 'off', from: false, to: true })), ...b.value.changed.map((id) => ({ kind: 'edited' as const, recordId: id, dealId: input.dealId, field: 'off', from: true, to: false }))],
      inverse: { command: 'SetItemsOff', input: { dealId: input.dealId, off: b.value.changed, on: a.value.changed, offBySwap: b.value.changed.filter((id) => state.items[id]?.offBySwap) } },
      message: !b.value.changed.length ? `${label} turned off`
        : !a.value.changed.length ? `${label} turned on again` : `${items} changed`,
    });
  },
});

/** an item's grouping: the section and subsection it is listed under, if any */
const Group = z.object({
  id: ItemId,
  section: z.string().optional().describe('The section heading to list the item under'),
  subsection: z.string().optional().describe('The subsection heading to list the item under'),
  workstream: z.string().optional().describe('The workstream to give the item: unchanged if absent, cleared if blank'),
});
type Group = z.infer<typeof Group>;

/**
 * The firm's lists as items can be added from them (linking design, section 4): a list in two versions gives only
 * the items every version holds, which stay whichever is chosen, and nothing while a version is deleted or unreadable.
 * Every other list is as it is.
 */
export function usableFirm(state: Pick<State, 'firmList' | 'conflicts'>, any = false): FirmList {
  return firmOf(Object.values(state.firmList).map((l) => {
    const c = state.conflicts[l.id]; if (!c) return l;
    const vs = c.versions.map((v) => v.data as ListRecord | null);
    // `any`: the items any version holds, for what a swap leaves behind, so an item only one version holds is not left on
    if (any) { const seen = new Set<string>(); return { ...l, items: vs.flatMap((v) => v?.items ?? []).filter((i) => !seen.has(key(i.text)) && !!seen.add(key(i.text))) }; }
    if (vs.some((v) => !v)) return { ...l, items: [] };
    const held = vs.slice(1).map((v) => new Set(v!.items.map((i) => key(i.text))));
    return { ...l, items: vs[0]!.items.filter((i) => held.every((h) => h.has(key(i.text)))) };
  }));
}

/**
 * The items a deal holds whose section or subsection is not the one the firm's list now gives them, with the grouping the
 * list gives: a deal that took a list before it had sections is grouped as the list
 * now is when the list is brought in again. A list in two versions regroups nothing until a person has chosen.
 */
export function regrouped(state: Pick<State, 'items' | 'firmList' | 'conflicts'>, deal: { id: string; product?: string; sector?: string; technology?: string }): Group[] {
  return itemsFor(firmOf(Object.values(state.firmList).filter((l) => !state.conflicts[l.id])), deal).flatMap((w) => {
    const it = state.items[itemId(deal.id, w.text)];
    if (!it) return [];
    // a deal item with no workstream takes the one the list gives it; one it has is never changed
    const fills = !it.workstream && !!w.workstream;
    if (!fills && (it.section ?? '') === (w.section ?? '') && (it.subsection ?? '') === (w.subsection ?? '')) return [];
    return [{ id: it.id, ...itemHeadings({ ...w, workstream: fills ? w.workstream : undefined }) }];
  });
}

/** Group a deal's items under the sections and subsections given, with Undo putting the old grouping back. Nothing else of an item changes, turned off or not. */
export const RegroupDealItems = define({
  name: 'RegroupDealItems',
  description: 'Group a deal\'s checklist items under the sections and subsections of the firm\'s list',
  confirms: false,
  input: z.object({
    dealId: DealId,
    groups: z.array(Group).min(1).describe('The items and the section and subsection each is listed under'),
  }),
  targets: (_s, i) => i.groups.map((g) => g.id),
  plan(state, input, ctx) {
    const upserts: Upsert[] = []; const was: Group[] = [];
    for (const g of input.groups) {
      const it = state.items[g.id]; if (!it) return fail(notFound('That checklist item is not here any more', g.id));
      const { section: _s, subsection: _ss, workstream: _w, ...rest } = it;
      const workstream = g.workstream === undefined ? it.workstream : g.workstream;
      const record = { ...rest, ...itemHeadings({ ...g, workstream }), updatedAt: ctx.at };
      upserts.push({ kind: 'item', record, expectedRev: it.rev });
      was.push({ id: it.id, ...itemHeadings(it), workstream: it.workstream ?? '' });
    }
    return ok({
      dealId: input.dealId, upserts, audit: [],
      inverse: { command: 'RegroupDealItems', input: { dealId: input.dealId, groups: was } },
      message: `${plural(upserts.length, 'item')} grouped as the firm’s list`,
    });
  },
});

/** The deals a list brought in is added to: every deal not marked Closed that uses it (linking design, section 4). */
export const dealsForBringIn = (state: Pick<State, 'deals'>, list: { layer: Layer; name: string }) => Object.values(state.deals)
  .filter((d) => d.group !== 'closed' && dealLayers(d)
    .some((x) => x.layer === list.layer && namesMatch(x.value, list.name)));

export const LIST_CHANGED_SINCE_REVIEW = 'The list changed. Go back and review it again.';
/** A list with no items is refused: the command's own text, which the import actions share (#1627). */
export const LIST_HAS_NO_ITEMS = 'This list has no items';

const generalListId = listId('broad', '');
export const ListReviewRevisions = z.object({
  destination: z.number().int().nonnegative().nullable()
    .describe('The revision of the list being replaced that the person reviewed, or null when it was new'),
  general: z.number().int().nonnegative().optional()
    .describe('The revision of the general list that the person reviewed'),
});
export type ListReviewRevisions = z.infer<typeof ListReviewRevisions>;

function reviewedListChanged(state: State, current: ListRecord | undefined, reviewed?: ListReviewRevisions) {
  if (!reviewed) return false;
  if (reviewed.destination !== (current?.rev ?? null)) return true;
  return reviewed.general !== undefined && reviewed.general !== (state.firmList[generalListId]?.rev ?? 0);
}

function reviewedGeneral(rev: number | undefined): Plan['expects'] {
  return rev === undefined ? undefined : [{ kind: 'firmList', id: generalListId, rev }];
}

function sameImportedList(current: ListRecord, next: ListRecord) {
  return sameContent(current, next) && current.file === next.file
    && current.fileDate === next.fileDate && current.name === next.name;
}

const ImportedList = FirmLayerList.omit({ by: true, at: true });

function prepareImportedList(
  state: State, list: z.infer<typeof ImportedList>, name: string, id: string, current: ListRecord | undefined,
  reviewed: ListReviewRevisions | undefined, ctx: PlanCtx,
): Result<ListRecord> {
  if (list.layer !== 'broad' && !key(name)) {
    return fail(rejected(`Give the ${LAYER_NAMES[list.layer].one.toLowerCase()} list a name`));
  }
  const items = list.items.filter((item) => key(item.text));
  if (!items.length) return fail(rejected(LIST_HAS_NO_ITEMS));
  // An unchanged import still cannot accept a list with competing versions.
  const split = state.conflicts[id];
  if (split) {
    const count = versionsWord(split.versions.length).toLowerCase();
    return fail(rejected(`${conflictLabel(state, split)} has ${count}. Choose one first`));
  }
  if (reviewedListChanged(state, current, reviewed)) return fail(rejected(LIST_CHANGED_SINCE_REVIEW));
  return ok(ListRecord.parse({
    ...list, name, items, by: ctx.actor, at: ctx.at, id, rev: current?.rev ?? 0,
    createdAt: current?.createdAt ?? ctx.at, updatedAt: ctx.at,
  }));
}

/**
 * Bring in one list of the firm's: the general list, or the list for one structure, sector or technology. It is a record
 * of its own (`listId`), so it replaces only the list of that layer and name. This writes the list only; the deals then
 * gain its items one deal at a time, each its own operation (see bringIn in ../checklistImport.ts), since a deal's records
 * are kept apart. Undo puts that list's previous version back, or removes a list that was new.
 */
export const BringInList = define({
  name: 'BringInList',
  description: 'Bring in one of the firm\'s checklist lists, general or for a structure, sector or technology',
  confirms: false,
  input: z.object({
    list: ImportedList.describe('The list to bring in'),
    reviewed: ListReviewRevisions.optional()
      .describe('The revisions the person reviewed; refused if they changed since'),
  }),
  targets(_state, { list }) {
    return [listId(list.layer, list.name)];
  },
  plan(state, input, ctx) {
    const list = input.list;
    const name = list.layer === 'broad' ? '' : list.name;
    const id = listId(list.layer, name);
    const cur = state.firmList[id];
    const prepared = prepareImportedList(state, list, name, id, cur, input.reviewed, ctx);
    if (!prepared.ok) return prepared;
    const record = prepared.value;
    // An identical list from the same file and date writes nothing. Deals still get missing items.
    const expects = reviewedGeneral(input.reviewed?.general);
    if (cur && sameImportedList(cur, record)) {
      const unchanged = input.reviewed
        ? [{ kind: 'firmList' as const, id, rev: cur.rev }, ...(expects ?? [])]
        : undefined;
      return ok({ upserts: [], audit: [], expects: unchanged });
    }
    return ok({
      upserts: [{ kind: 'firmList', record, expectedRev: cur ? cur.rev : null }],
      expects,
      audit: [],
      inverse: { command: 'RestoreList', input: { id, list: cur ?? null } },
      message: `${list.layer === 'broad' ? 'The general list' : `The ${name} list`} imported`,
    });
  },
});

/** The undo of a bring-in: one list as it was, or gone when it was new. */
export const RestoreList = define({
  name: 'RestoreList',
  description: 'Put one of the firm\'s lists back as it was, or remove it when it was new; Undo of bringing in a list',
  confirms: false,
  input: z.object({
    id: ListId,
    list: ListRecord.nullable().describe('The list as it was, or null when it did not exist'),
  }),
  targets: (_s, i) => [i.id],
  plan(state, input, ctx) {
    const cur = state.firmList[input.id];
    if (!cur && !input.list) return ok({ upserts: [], audit: [] });
    const said = 'The firm’s checklist is as it was';
    if (!input.list) return ok({ upserts: [], removes: [{ kind: 'firmList', id: cur!.id, rev: cur!.rev }], audit: [], inverse: { command: 'RestoreList', input: { id: input.id, list: cur } }, message: said });
    const record = ListRecord.parse({ ...input.list, rev: cur?.rev ?? 0, updatedAt: ctx.at });
    return ok({ upserts: [{ kind: 'firmList', record, expectedRev: cur ? cur.rev : null }], audit: [], inverse: { command: 'RestoreList', input: { id: input.id, list: cur ?? null } }, message: said });
  },
});

/**
 * The firm's items a deal should hold and does not, for "Add them", creating a deal, or a bring-in. From a list in two
 * versions, only the items every version holds (linking design, section 4).
 */
export function missingItems(state: Pick<State, 'items' | 'firmList' | 'conflicts'>, deal: { id: string; product?: string; sector?: string; technology?: string }): Wanted[] {
  return itemsFor(usableFirm(state), deal).filter((w) => !state.items[itemId(deal.id, w.text)]);
}

/**
 * #91: The deal's items that a swap turned off and a list the deal now uses holds, so a bring-in turns them on.
 * An item a person turned off has no `offBySwap` mark and stays off (linking design, section 5).
 */
export function swappedOffNowWanted(
  state: Pick<State, 'items' | 'firmList' | 'conflicts'>,
  deal: { id: string; product?: string; sector?: string; technology?: string },
): string[] {
  const wanted = new Set(itemsFor(usableFirm(state), deal).map((w) => key(w.text)));
  return Object.values(state.items)
    .filter((it) => it.dealId === deal.id && it.off && it.offBySwap && wanted.has(key(it.text)))
    .map((it) => it.id);
}

/**
 * What "Add them" would add on opening a deal's Checklist (section 5, "On opening a deal"): the firm's items the deal is
 * missing. Not offered on a deal marked Closed, one whose items are not loaded in this Store, or one in two versions.
 */
export function offeredItems(state: Pick<State, 'deals' | 'items' | 'firmList' | 'conflicts' | 'dealLoad'>, dealId: string): Wanted[] {
  const d = state.deals[dealId];
  if (!d || d.group === 'closed' || state.dealLoad[dealId] !== 'loaded' || state.conflicts[dealId]) return [];
  // only when this PC's copy of each list the deal's items came from is at least as new as the version that added them,
  // so a PC that is behind never offers wordings the firm has dropped. A list this PC does not hold offers nothing anyway.
  const firm = firmOf(state.firmList);
  for (const it of Object.values(state.items)) {
    if (it.dealId !== dealId) continue;
    for (const f of it.from) {
      if (f.rev === undefined || f.layer === 'deal') continue;
      const here = findList(firm, f.layer, f.value);
      if (here && here.rev < f.rev) return [];
    }
  }
  return missingItems(state, d);
}
