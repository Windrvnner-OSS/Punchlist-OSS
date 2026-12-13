/**
 * The firm's checklist and each deal's items (linking design, sections 4 and 5).
 *
 * The firm keeps its lists in four layers: the general list, and a list for each structure, sector and technology. A deal
 * is checked against the general list plus the lists named by its Structure (`product`), Sector and Technology. Each
 * deal holds its own items, which are only ever added, never removed or reworded; a person can turn one off.
 *
 * An item's identity is its deal plus its wording, normalized (`key`), so the same wording added twice, on one PC or
 * two, is one item.
 */
import { z } from 'zod';
import { comparisonKey, namesMatch, partyIdPart } from './names';
import { DealId, QuestionId } from './model';
import { sha256 } from './sha256';
import { oneLine } from './whitespace';

/** The layers in the order the checks and the Checklist page take them. `broad` is the general list, `product` the structure. */
export const LAYERS = ['broad', 'product', 'sector', 'technology'] as const;
export type Layer = typeof LAYERS[number];
/** The checklist layers a deal can name or change. The general list always applies. */
export const DEAL_LAYERS = LAYERS.filter((layer) => layer !== 'broad');
/** The singular and plural labels for each checklist layer. */
export const LAYER_NAMES: Record<Layer, { one: string; many: string }> = {
  broad: { one: 'General', many: 'General' }, product: { one: 'Structure', many: 'Structures' },
  sector: { one: 'Sector', many: 'Sectors' }, technology: { one: 'Technology', many: 'Technologies' },
};

/**
 * A wording folded for comparing only, never for storing or showing (the app keeps and shows every wording exactly as it
 * was handed over): Unicode NFC; zero-width characters and soft hyphens removed; curly and low quotes, primes
 * and modifier apostrophes made straight; the dashes U+2010–U+2015 and the minus sign made "-"; non-breaking spaces made
 * spaces; the common ligatures unfolded; white space trimmed, and each run of it made one space.
 */
export function norm(text: string): string {
  return oneLine(text.normalize('NFC')
    .replace(/[​-‍⁠﻿­]/g, '')
    .replace(/[‘’‚‛′ʼʹ]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[   ]/g, ' ')
    .replace(/[ﬀ-ﬆ]/g, (c) => c.normalize('NFKC')));
}

/**
 * What makes two checklist wordings one item: the app's name rule (`comparisonKey`, #262, #1889) on the wording with
 * its edge spaces trimmed. Capitals and accents never make two items; inner spaces and punctuation, a final period
 * and the shape of a quote or dash included, are as written.
 */
export function key(text: string): string {
  return comparisonKey(text.trim());
}

/** The earlier comparison, for wording that is not a checklist item: `norm()`, case folded, final period dropped. */
export function foldedWordingKey(text: string): string {
  return norm(text).toUpperCase().toLowerCase().replace(/\.$/, '').trim();
}

/** an item's id: `i_` and the first 24 hex digits of the SHA-256 of the deal's id, a NUL, and the wording's key */
export function itemId(dealId: string, text: string): string {
  return 'i_' + sha256(`${dealId}\0${key(text)}`, 'hex', 24);
}

/**
 * One item of one list of the firm's, as brought in: its wording and, if the file had them, its section and subsection
 * headings. `was` is the file's own wording when a person took a suggested rewording, so that the same file brought in
 * again offers that rewording already checked rather than adding the old wording as a second item.
 */
export const ListItem = z.object({
  text: z.string().min(1).describe('The item\'s wording'),
  section: z.string().optional().describe('The section heading it is under'),
  subsection: z.string().optional().describe('The subsection heading it is under'),
  workstream: z.string().optional().describe('The firm workstream the import matched it to'),
  was: z.string().optional().describe('The file\'s own wording, when a person took a suggested rewording'),
}).loose();
export type ListItem = z.infer<typeof ListItem>;

/** One list: the general list (no name), or the list for one structure, sector or technology. */
export const FirmLayerList = z.object({
  layer: z.enum(LAYERS)
    .describe('Which layer the list is for: broad (the general list), product (a structure), sector or technology'),
  /** the structure, sector or technology the list is for, as it reads in pick lists; '' for the general list */
  name: z.string().describe('The structure, sector or technology the list is for; blank for the general list'),
  items: z.array(ListItem).describe('The list\'s items'),
  /** who brought this list in, and when */
  by: z.string().describe('Who brought the list in'),
  at: z.string().describe('When the list was brought in'),
  /** the file it came from, and the file's own date (YYYY-MM-DD, '' when unknown): an older file asks before it replaces a newer one */
  file: z.string().default('').describe('The file the list came from'),
  fileDate: z.string().default('').describe('The file\'s own date as YYYY-MM-DD, or blank when unknown'),
}).loose();
export type FirmLayerList = z.infer<typeof FirmLayerList>;

/**
 * One list of the firm's as a shared record (kind `firmList`; linking design, section 4). Each list is a record of
 * its own, so two different lists brought in on two PCs at once both stand, and only the same list brought in on two PCs
 * at once can be in two versions. Its id is fixed by what the list is (`listId`), so the same list on two PCs is one record.
 */
export const ListId = z.string().regex(/^l_[0-9a-f]{24}$/).describe('The id of a checklist list');
export const ListRecord = FirmLayerList.extend({
  id: ListId,
  rev: z.number().int().nonnegative().describe('How many times the record has been written'),
  createdAt: z.string().describe('When the record was made'),
  updatedAt: z.string().describe('When the record was last written'),
});
export type ListRecord = z.infer<typeof ListRecord>;

/**
 * A list ID is `l_` and the first 24 hex digits of the SHA-256 of its layer, a NUL, and its name ID part.
 * The general list uses an empty name ID part.
 */
export function listId(layer: Layer, name: string): string {
  return 'l_' + sha256(`${layer}\0${layer === 'broad' ? '' : partyIdPart(name)}`, 'hex', 24);
}

/** The firm's lists, read together: what the functions below take. */
export interface FirmList<T extends FirmLayerList = FirmLayerList> { lists: T[] }

/** Every PC orders the firm's lists by layer, then by name ID part in code-unit order. */
export function firmOf(records: Record<string, ListRecord> | ListRecord[]): FirmList<ListRecord> {
  const all = Array.isArray(records) ? records : Object.values(records);
  const lists = [...all].sort((a, b) => {
    const layerOrder = LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer);
    if (layerOrder) return layerOrder;
    const first = partyIdPart(a.name);
    const second = partyIdPart(b.name);
    return first < second ? -1 : first > second ? 1 : 0;
  });
  return { lists };
}

/** Where an item came from: a layer of the firm's list (and which list in it). 'deal' stays in the schema but nothing
 * writes it: there is no Add an item. */
export const ItemFrom = z.object({
  layer: z.enum([...LAYERS, 'deal']).describe('The layer of the firm\'s list that the item came from'),
  value: z.string().default('').describe('Which list in that layer'),
  /** the rev of that list that added the item (linking design, section 5): a PC whose copy of the list is older
   *  offers no "Add them" */
  rev: z.number().int().nonnegative().optional().describe('The revision of that list that added the item'),
}).loose();
export type ItemFrom = z.infer<typeof ItemFrom>;

const nonblank = z.string().refine((text) => !!text.trim(), 'Enter nonblank text');
const ResolutionSource = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('document').describe('The source is a document'),
    docId: z.string().min(1).describe('The id of the document'),
    page: z.number().int().positive().optional().describe('The page of the document, from 1'),
  }),
  z.strictObject({
    kind: z.literal('response').describe('The source is a question\'s response'),
    questionId: QuestionId.describe('The id of the question whose response settles the item'),
    response: z.string().min(1).describe('The content mark of the response when it settled the item'),
  }),
  z.strictObject({
    kind: z.literal('note').describe('The source is a typed note'),
    text: nonblank.describe('The note, as typed'),
  }),
]);
export type ResolutionSource = z.infer<typeof ResolutionSource>;
export const ItemResolution = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('resolved').describe('The item was marked resolved'),
    source: ResolutionSource.describe('What settled the item'),
  }),
  z.strictObject({
    status: z.literal('not-resolved').describe('The item was marked not resolved'),
    reason: nonblank.describe('Why the item is not resolved, as typed'),
  }),
]);
export type ItemResolution = z.infer<typeof ItemResolution>;

/** One item on one deal (kind `item`). A person can turn it off or on and record how it was resolved. */
export const ItemId = z.string().regex(/^i_[0-9a-f]{24}$/).describe('The id of a checklist item');
export const Item = z.object({
  id: ItemId,
  dealId: DealId,
  rev: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** the wording, normalized (norm) */
  text: z.string().min(1),
  /** the version of norm() and key() the id was made with */
  normV: z.literal(1).default(1),
  /** where it comes from (bookkeeping): every layer and list that holds it */
  from: z.array(ItemFrom).default([]),
  /** the section heading it was listed under, when its list had one */
  section: z.string().optional(),
  /** the subsection heading under its section, when its list had one */
  subsection: z.string().optional(),
  /** the workstream the import matched it to, from the firm's list (docs/decisions.md, workstreams) */
  workstream: z.string().optional(),
  /** true while a person has turned it off for this deal */
  off: z.boolean().default(false),
  /** true while it is off because a swap turned it off, not a person: only these come back on when the list is picked again */
  offBySwap: z.boolean().optional(),
  resolution: ItemResolution.optional(),
}).loose();
export type Item = z.infer<typeof Item>;

/** A deal's layers: which list of each layer applies to it. The general list always does. */
export function dealLayers(d: Partial<Record<typeof DEAL_LAYERS[number], string>>): { layer: Layer; value: string }[] {
  const layers: { layer: Layer; value: string }[] = [];
  for (const layer of LAYERS) {
    const value = layer === 'broad' ? '' : d[layer] ?? '';
    if (layer === 'broad' || key(value) !== '') layers.push({ layer, value });
  }
  return layers;
}

/** Find the firm's list by layer and the app's name rule (#262). */
export function findList<T extends FirmLayerList>(
  firm: FirmList<T> | null | undefined, layer: Layer, name: string,
): T | undefined {
  return firm?.lists.find((l) => l.layer === layer && (layer === 'broad' || namesMatch(l.name, name)));
}

/** Where a list item sits: its section, subsection and matched workstream, each only when it has one. */
export const itemHeadings = (it: { section?: string; subsection?: string; workstream?: string }) => ({
  ...(it.section ? { section: it.section } : {}),
  ...(it.subsection ? { subsection: it.subsection } : {}),
  ...(it.workstream ? { workstream: it.workstream } : {}),
});

/** An item a deal should hold, with the headings and matched workstream its list gives it */
type ItemWanted = {
  text: string; section?: string; subsection?: string; workstream?: string; from: ItemFrom[];
};

/**
 * What the firm's list says a deal should hold: each item of each of its layers, in layer order, once. An item in two
 * layers names both in `from`.
 */
export function itemsFor(
  firm: FirmList | null | undefined, d: { product?: string; sector?: string; technology?: string },
): ItemWanted[] {
  const out = new Map<string, ItemWanted>();
  for (const { layer, value } of dealLayers(d)) {
    const list = findList(firm, layer, value); if (!list) continue;
    for (const it of list.items) {
      const text = it.text; const k = key(text); if (!k) continue;   // the wording stays as the list has it
      const had = out.get(k); const rev = (list as { rev?: unknown }).rev; const from = { layer, value: list.name, ...(typeof rev === 'number' ? { rev } : {}) };
      if (had) {
        if (!had.from.some((f) => f.layer === layer && namesMatch(f.value, list.name))) had.from.push(from);
      }
      else out.set(k, { text, ...itemHeadings(it), from: [from] });
    }
  }
  return [...out.values()];
}

/**
 * The items a change of one layer leaves behind: those on the deal, still on, that the old list holds and no list the
 * deal will have after the change does (the general list, its other layers, the new list). An item a person added to the
 * deal is never among them. Offered to be turned off with the change (a wrong technology picked by mistake).
 */
export function leftBehind(firm: FirmList | null | undefined, items: Item[], d: { product?: string; sector?: string; technology?: string }, layer: Exclude<Layer, 'broad'>, next: string): Item[] {
  const old = findList(firm, layer, d[layer] ?? '');
  if (!old || namesMatch(d[layer] ?? '', next)) return [];
  const was = new Set(old.items.map((it) => key(it.text)));
  const stays = new Set(itemsFor(firm, { ...d, [layer]: next }).map((w) => key(w.text)));
  return items.filter((i) => !i.off && was.has(key(i.text)) && !stays.has(key(i.text)) && !i.from.some((f) => f.layer === 'deal'));
}

/**
 * The new list's items that are on the deal but turned off by a swap, as a list picked again after being changed away
 * from leaves them. An item a person turned off stays off (linking design, section 5).
 */
export function turnedOffIn(firm: FirmList | null | undefined, items: Item[], d: { product?: string; sector?: string; technology?: string }, layer: Exclude<Layer, 'broad'>, next: string): Item[] {
  const list = findList(firm, layer, next);
  if (!list || namesMatch(d[layer] ?? '', next)) return [];
  const has = new Set(list.items.map((it) => key(it.text)));
  // an item a list the deal already has holds was turned off by a person, not by a swap: it stays off
  const held = new Set(itemsFor(firm, d).map((w) => key(w.text)));
  return items.filter((i) => i.off && i.offBySwap && has.has(key(i.text)) && !held.has(key(i.text)));
}

/** The deal's items in the order the design gives (section 5): by layer, then in the order of the firm's current list, then the rest by when they were added. */
export function orderItems(items: Item[], firm: FirmList | null | undefined): Item[] {
  const place = new Map<string, number>(); let n = 0;
  for (const layer of LAYERS) for (const l of firm?.lists.filter((x) => x.layer === layer) ?? []) for (const it of l.items) { const k = key(it.text); if (!place.has(k)) place.set(k, n++); }
  const rank = (it: Item) => { const f = it.from.find((x) => x.layer !== 'deal'); return f ? LAYERS.indexOf(f.layer as Layer) : LAYERS.length; };
  return [...items].sort((a, b) => {
    const pa = place.get(key(a.text)), pb = place.get(key(b.text));
    if (pa !== undefined || pb !== undefined) { if (pa === undefined) return 1; if (pb === undefined) return -1; if (pa !== pb) return pa - pb; }
    return rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  });
}
