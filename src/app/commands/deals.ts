import { z } from 'zod';
import { control } from '../../control';
import { define, type PlanCtx } from '../command';
import { typedDeleteNameMatches } from '../dealDeleteName';
import { Deal, DealGroup, DealId, Folder, Tombstone, memberId } from '../../domain/model';
import { firstMember } from './members';
import { ok, fail, notFound, rejected } from '../../domain/result';
import { ItemId, leftBehind, turnedOffIn } from '../../domain/checklist';
import { namesMatch } from '../../domain/names';
import { windowsPath } from '../../domain/sheets';
import { addItems, missingItems, setOff, usableFirm } from './checklist';
import type { State } from '../state';
import { DataRoomFolderPath } from '../folderInput';

/** the longest a folder's label can be, on a new deal, on folders added later and when it is changed */
export const FOLDER_LABEL_MAX = control.limits.folderLabelMax;
const LabelText = z.string().trim().max(FOLDER_LABEL_MAX, `Keep the label under ${FOLDER_LABEL_MAX} characters`)
  .describe('The name shown for the folder');
// Older operations and callers can write deal records without asking this PC to index a folder.
const IndexHere = z.literal(true).optional().describe('True when this PC indexes the folders now');
export const TypedFolderInput = z.strictObject({
  path: DataRoomFolderPath,
  label: LabelText.optional(),
});
// Internal callers may provide a stored folder. Indexing progress is not command input.
const FolderInput = z.object({
  ...TypedFolderInput.shape,
  label: LabelText,
  files: z.number().int().nonnegative().describe('How many files the folder holds'),
  size: z.string().describe('The folder\'s size as shown, such as "1.2 GB"'),
});

/** A deal's name as it is kept: the spaces at both ends trimmed, and everything else as typed (#1121). */
export const cleanName = (n: string) => n.trim();
// Deal lookup trims edge whitespace and treats each whitespace run, including non-breaking spaces, as one space.
export const sameName = (n: string) => n.trim().replace(/\s+/g, ' ');
/** the longest name a deal can have, "Project " included, whether it was made or renamed */
export const DEAL_NAME_MAX = control.limits.dealNameMax;
/**
 * The word "Project" at the start of a deal's name, in any capitals, followed by anything but a letter, accent or
 * digit: "Project-Contoso", "Project: Contoso" and "Project" have it, "Projector" and "Project2" do not. Misspellings are
 * left as typed. A pattern's source, used after ^ with the "u" and "i" flags.
 */
export const PROJECT_WORD = String.raw`project(?![\p{L}\p{M}\p{N}])`;
const STARTS_WITH_PROJECT = new RegExp(`^${PROJECT_WORD}`, 'iu');
const startsWithProject = (n: string) => STARTS_WITH_PROJECT.test(n);
/** Remove the same Project word in both uses, keeping meaningful punctuation in display names (#628). */
export function bareDealName(name: string, use: 'display' | 'navigation' = 'display') {
  if (!startsWithProject(name)) return name;
  const suffix = name.slice('Project'.length);
  if (use === 'navigation') return suffix.replace(/^[^\p{L}\p{N}]*/u, '');
  return suffix.replace(/^(?:\s+|[-:–—]\s*)/u, '') || name;
}
/**
 * A deal's name as kept, on a new deal and a rename alike: "Project " goes in front when the name doesn't already start
 * with it; when it does, only that word is written "Project" and the rest stays as typed.
 */
export const withProject = (n: string) => {
  if (!startsWithProject(n)) return `Project ${n}`;
  return `Project${n.slice('project'.length)}`;
};
/** how long a name field lets the person type: a name without "Project", once cleaned as it will be kept, leaves room
 * for the 8 characters it gets */
export const dealNameRoom = (typed: string) => {
  if (startsWithProject(cleanName(typed))) return DEAL_NAME_MAX;
  return DEAL_NAME_MAX - 8;
};

export const createDealInput = z.object({
  name: z.string().trim().min(1, 'Give the deal a name')
    .describe('The deal\'s name; "Project " is put in front when missing'),
  folders: z.array(FolderInput).min(0).describe('The data room folders to add to the deal'),
  indexHere: IndexHere,
  counterparty: z.string().trim().optional().describe('The other party to the deal'),
  product: z.string().trim().optional().describe('The deal\'s structure, as named in the firm\'s checklist lists'),
  sector: z.string().trim().optional().describe('The deal\'s sector, as named in the firm\'s checklist lists'),
  technology: z.string().trim().optional()
    .describe('The deal\'s technology, as named in the firm\'s checklist lists'),
});

export const CreateDeal = define({
  name: 'CreateDeal',
  description: 'Create a deal with its data room folders, and add it to the person\'s deals',
  // The window asks first only when a deal of the same name or data room exists: the twin check
  // (src/ui/twin.tsx, mounted in src/ui/dialogs.tsx)
  confirms: true,
  input: createDealInput,
  targets: () => [],
  plan(state, input, ctx) {
    const seen = new Set<string>();
    for (const [at, f] of input.folders.entries()) {
      const key = windowsPath(f.path);
      if (seen.has(key)) return fail(rejected(`${f.path} is listed twice`));
      seen.add(key);
      // a folder inside another, or holding one, would have its documents read twice (#1739)
      const inside = overlap(input.folders.slice(0, at).map((x) => Folder.parse(x)), f);
      if (inside) return fail(rejected(inside));
    }
    const id = ctx.ids.next('d');
    const name = withProject(cleanName(input.name));
    if (name.length > DEAL_NAME_MAX) return fail(rejected(`Keep the name under ${DEAL_NAME_MAX} characters`));
    // two deals may have the same name: many deals do
    const deal = Deal.parse({
      id, rev: 0, createdAt: ctx.at, updatedAt: ctx.at, name,
      // optional on the New deal form; also set at the top right of the deal page
      counterparty: input.counterparty ?? '',
      product: input.product ?? '', sector: input.sector ?? '', technology: input.technology ?? '',   // picked on the New deal form; their lists' items come with the general list
      stage: input.folders.length ? 'indexing' : 'ready',
      folders: input.folders.map((f) => Folder.parse({ ...f, indexed: 0, reviewed: 0 })),
      log: input.folders.length ? [`Indexing ${input.folders.length} folder${input.folders.length > 1 ? 's' : ''}`] : [],
    });
    return ok({
      dealId: id,
      // the deal goes into the list of the person who created it
      upserts: [{ kind: 'deal', record: deal, expectedRev: null }, { kind: 'member', record: firstMember(id, ctx.actor, ctx.at), expectedRev: null }],
      index: { dealId: '_', add: [{ kind: 'deal', id }, { kind: 'member', id: memberId(id, ctx.actor) }] },
      audit: [{ kind: 'created', recordId: id, dealId: id, text: name }],
      indexFolders: input.indexHere ? deal.folders.map((folder) => folder.path) : undefined,
      message: `${name} created`,
      dealIds: [id],
      alwaysSay: input.indexHere,
      // the firm's general list goes on the new deal straight after, in an operation of its own: a deal's items are filed
      // under the deal, and this change is filed with the list of deals
      effect: async () => { const items = missingItems(state, deal); return items.length ? { command: 'AddDealItems', input: { dealId: id, items, fresh: true } } : null; },
    });
  },
});

export const folderInside = (path: string, parent: string) => windowsPath(path).startsWith(windowsPath(parent) + '\\');

/** Why `f` cannot go on beside `folders`: it is inside one of them, or holds one. Null when it overlaps none. */
export function overlap(folders: Folder[], f: { path: string; label?: string }): string | null {
  const name = f.label || f.path;
  const outer = folders.find(({ path }) => folderInside(f.path, path));
  if (outer) return `${name} is inside ${outer.label || outer.path}, already on this deal`;
  const inner = folders.find(({ path }) => folderInside(path, f.path));
  if (inner) return `${inner.label || inner.path}, already on this deal, is inside ${name}`;
  return null;
}

/** Where a folder whose row is `at` (removed rows counted) goes among the folders on the deal: after the ones listed above it. */
function liveAt(d: Pick<Deal, 'removed'>, at: number, path: string, n: number): number {
  const key = windowsPath(path);
  return Math.max(0, Math.min(n, at - d.removed.filter((r) => windowsPath(r.path) !== key && r.at < at).length));
}

export const AddFolders = define({
  name: 'AddFolders',
  description: 'Add data room folders to a deal',
  confirms: true,
  input: z.object({
    dealId: DealId,
    folders: z.array(FolderInput).min(1).describe('The folders to add'),
    indexHere: IndexHere,
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const have = new Set(d.folders.map((f) => windowsPath(f.path)));
    for (const f of input.folders) {
      const key = windowsPath(f.path);
      if (have.has(key)) return fail(rejected(`${f.label || f.path} is already on this deal`));
      have.add(key);
    }
    // a folder inside one on the deal, or holding one, would have its documents read twice (the dialog says so first;
    // this holds when a folder was put back while another inside it waited to be added)
    for (const [i, f] of input.folders.entries()) { const o = overlap([...d.folders, ...input.folders.slice(0, i).map((x) => Folder.parse(x))], f); if (o) return fail(rejected(o)); }
    // a removed folder added again is indexed again, in its own row: it is no longer listed as removed, and no row moves
    const folders = [...d.folders]; let removed = d.removed;
    for (const f of input.folders.map((x) => Folder.parse({ ...x, indexed: 0, reviewed: 0 }))) {
      const was = removed.find((r) => windowsPath(r.path) === windowsPath(f.path));
      if (!was) { folders.push(f); continue; }
      removed = removed.filter((r) => r !== was);
      folders.splice(liveAt({ removed }, was.at, f.path, folders.length), 0, f);
    }
    const deal: Deal = { ...d, stage: 'indexing', folders, removed, updatedAt: ctx.at };
    const paths = input.folders.map((folder) => folder.path);
    return ok({
      dealId: d.id,
      upserts: [{ kind: 'deal', record: deal, expectedRev: d.rev }],
      audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'folders', to: paths }],
      indexFolders: input.indexHere ? paths : undefined,
      message: `${paths.length} folder${paths.length > 1 ? 's' : ''} added`,
      alwaysSay: input.indexHere,
    });
  },
});

/** Indexing finished (or its final counts changed): the deal is written once, through this command. Progress under way is only shown, never saved. */
export const RecordIndexingProgress = define({
  name: 'RecordIndexingProgress',
  description: 'Save the folder counts and log lines of indexing; the deal stays indexing until it is done',
  confirms: false,
  input: z.object({
    dealId: DealId,
    folders: z.array(Folder).describe('The deal\'s folders with their final counts'),
    log: z.array(z.string()).describe('The indexing log lines to keep'),
    done: z.boolean().describe('True when indexing has finished'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    // only the folders still on the deal: one a person removed while it was being indexed is not put back
    const got = new Map(input.folders.map((f) => [f.path, f]));
    const folders = d.folders.map((f) => got.get(f.path) ?? f);
    const deal: Deal = { ...d, folders, log: input.log, stage: input.done ? 'ready' : 'indexing', updatedAt: ctx.at };
    return ok({ dealId: d.id, upserts: [{ kind: 'deal', record: deal, expectedRev: d.rev }], audit: [] });
  },
});

/**
 * A person takes a folder off a deal. New checks and questions stop reading its documents; findings already made
 * keep their citations, which still open. The folder stays listed in the Folders dialog, under Removed, with Restore;
 * Restore and Undo put it back where it was, with its counts, and nothing is indexed again.
 */
export const RemoveFolder = define({
  name: 'RemoveFolder',
  description: 'Take a folder off a deal; it stays listed under Removed and can be restored',
  // The window asks first: the folder dialog's remove (src/ui/dialogs.tsx)
  confirms: true,
  input: z.object({
    dealId: DealId,
    path: z.string().min(1).describe('The path of the folder to take off the deal'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const i = d.folders.findIndex((f) => windowsPath(f.path) === windowsPath(input.path));
    if (i < 0) return fail(rejected('That folder is no longer on this deal'));
    const f = d.folders[i];
    // where it stood among the deal's folders, removed ones counted, so Restore puts it back there whatever was removed or restored since
    const at = foldersWithRemoved(d).findIndex((r) => !r.gone && r.f.path === f.path);
    const removed = [...d.removed.filter((r) => windowsPath(r.path) !== windowsPath(f.path)), { ...f, at }];
    const deal: Deal = { ...d, folders: d.folders.filter((_, j) => j !== i), removed, updatedAt: ctx.at };
    return ok({
      dealId: d.id, upserts: [{ kind: 'deal', record: deal, expectedRev: d.rev }],
      audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'folders', from: f.path }],
      message: `${f.label || f.path} removed`,
      inverse: { command: 'RestoreFolder', input: { dealId: d.id, path: f.path } },
    });
  },
});

/**
 * A deal's folders with the ones taken off it, each where it stood: the Folders dialog lists the removed ones under
 * Removed, in this order. `at` is the folder's place in this list when it was removed, removed ones counted.
 */
export function foldersWithRemoved(d: Pick<Deal, 'folders' | 'removed'>): { f: Folder; gone?: Deal['removed'][number] }[] {
  const rows: { f: Folder; gone?: Deal['removed'][number] }[] = d.folders.map((f) => ({ f }));
  // one on the deal again (from another PC, say) is listed once, as on it
  const on = new Set(d.folders.map((f) => windowsPath(f.path)));
  for (const r of [...d.removed].sort((a, b) => a.at - b.at)) {
    if (on.has(windowsPath(r.path))) continue;
    rows.splice(Math.min(r.at, rows.length), 0, { f: r, gone: r });
  }
  return rows;
}

/** Undo of RemoveFolder, and Restore in the Folders dialog: the folder goes back as it was, in its place. */
export const RestoreFolder = define({
  name: 'RestoreFolder',
  description: 'Put a removed folder back on a deal, in its place and with its counts',
  confirms: false,
  input: z.object({
    dealId: DealId,
    path: z.string().min(1).describe('The path of the folder to put back'),
    indexHere: IndexHere,
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const folderKey = windowsPath(input.path);
    if (d.folders.some((f) => windowsPath(f.path) === folderKey)) {
      return fail(rejected(`${input.path} is already on this deal`));
    }
    const row = d.removed.find((removed) => windowsPath(removed.path) === folderKey);
    if (!row) return fail(notFound('Removed folder not found', input.path));
    const { at, ...folder } = row;
    // a folder added since, inside this one or around it, would have its documents read twice: it says which
    const conflict = overlap(d.folders, folder);
    if (conflict) return fail(rejected(conflict));
    const folders = [...d.folders];
    folders.splice(liveAt(d, at, folder.path, folders.length), 0, folder);
    // Only the unread files remain when an unfinished folder is put back.
    const unfinished = folder.indexed < folder.files;
    const stage = unfinished ? 'indexing' : d.stage;
    const removed = d.removed.filter((r) => windowsPath(r.path) !== folderKey);
    const deal: Deal = { ...d, folders, stage, removed, updatedAt: ctx.at };
    return ok({
      dealId: d.id, upserts: [{ kind: 'deal', record: deal, expectedRev: d.rev }],
      audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'folders', to: [folder.path] }],
      indexFolders: input.indexHere && unfinished ? [folder.path] : undefined,
      message: `${folder.label || folder.path} restored`,
      inverse: { command: 'RemoveFolder', input: { dealId: d.id, path: folder.path } },
    });
  },
});

/** a deal's status, as one deal has it: "Pitch" */
export const GROUP_LABEL: Record<Deal['group'], string> = { live: 'Live', monitor: 'Monitoring', pitch: 'Pitch', closed: 'Closed' };
/** the same statuses as the list on the left names its sections, the deals under each: "Pitches". One name, in the number the place needs. */
export const GROUP_HEADING: Record<Deal['group'], string> = { live: 'Live', monitor: 'Monitoring', pitch: 'Pitches', closed: 'Closed' };

export const DealEditInput = z.object({
  dealId: DealId,
  name: z
    .string()
    .transform(cleanName)
    .pipe(z.string().min(1, 'A deal needs a name'))
    .transform(withProject)
    .pipe(z.string().max(DEAL_NAME_MAX, `Keep the name under ${DEAL_NAME_MAX} characters`))
    .optional()
    .describe('The new name; "Project " is put in front when missing'),
  group: DealGroup.optional().describe('The group the deal sits under: live, monitor, pitch or closed'),
  counterparty: z.string().trim().optional().describe('The other party to the deal'),
  product: z.string().trim().optional().describe('The deal\'s structure, as named in the firm\'s checklist lists'),
  sector: z.string().trim().optional().describe('The deal\'s sector, as named in the firm\'s checklist lists'),
  technology: z.string().trim().optional()
    .describe('The deal\'s technology, as named in the firm\'s checklist lists'),
  /** relabel one folder, named by its path */
  folder: z.object({
    path: z.string().min(1).describe('The path of the folder to relabel'),
    label: LabelText,
  }).optional().describe('The folder to relabel and its new label'),
  /**
   * checklist items turned off or on in the same change: how Undo takes back the items a new structure,
   * sector or technology added
   */
  itemsOff: z.array(ItemId).optional().describe('Checklist items to turn off in the same change'),
  itemsOn: z.array(ItemId).optional().describe('Checklist items to turn on in the same change'),
  /** a person picked another list for a layer: the old list's items go off and the new list's come back on */
  swap: z.boolean().optional()
    .describe('True when another list is picked for a layer: its items come on and the old list\'s go off'),
  /** of itemsOff, those to mark as turned off by a swap: how Undo and Redo keep a swap's mark */
  offBySwap: z.array(ItemId).optional().describe('Of the items turned off, those that a swap turned off'),
});

/**
 * A person changes what the deal is called, which group it sits under, or which way new questions run.
 * A rename gets "Project " in front when it doesn't start with it, as a new deal does.
 */
export const EditDeal = define({
  name: 'EditDeal',
  description: 'Change a deal\'s name, group, parties, structure, sector, technology or a folder\'s label',
  // The window asks first when picking another list takes checklist items off (src/ui/overview.tsx); other edits do not
  confirms: true,
  input: DealEditInput,
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const header = editDealHeader(d, input, ctx.at);
    if (!header.ok) return header;
    const { next, before, said } = header.value;
    const checklist = editChecklist(state, d, next, before, input, ctx);
    if (!checklist.ok) return checklist;
    const { added, on, off } = checklist.value;
    if (off.changed.length) said.push(`${off.changed.length} ${off.changed.length === 1 ? 'item' : 'items'} off`);
    const turnedOn = added.ids.length + on.changed.length;
    if (turnedOn) said.push(checklistAddedNotice(turnedOn, input.swap));
    if (!said.length) return ok({ dealId: d.id, upserts: [], audit: [] });
    return ok({
      dealId: d.id,
      upserts: [
        { kind: 'deal', record: next, expectedRev: d.rev }, ...added.upserts, ...off.upserts, ...on.upserts,
      ],
      ...(added.ids.length ? {
        index: { dealId: d.id, add: added.ids.map((id) => ({ kind: 'item' as const, id })) },
      } : {}),
      audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, text: said.join('; ') }],
      // Undo keeps the swap mark on items the swap brought or that were already off by a swap.
      inverse: { command: 'EditDeal', input: {
        dealId: d.id, ...before, itemsOff: [...added.ids, ...on.changed], itemsOn: off.changed,
        offBySwap: [...(input.swap ? added.ids : []), ...on.changed.filter((id) => state.items[id]?.offBySwap)],
      } },
      message: said.join(' · '),
      dealIds: [d.id],
    });
  },
});

function checklistAddedNotice(count: number, swap?: boolean): string {
  return swap ? `${count} added` : `${count} checklist ${count === 1 ? 'item' : 'items'} added`;
}

type DealEdit = z.output<typeof DealEditInput>;
type DealHeader = Partial<Pick<Deal, 'name' | 'group' | 'counterparty' | 'product' | 'sector' | 'technology'>>
  & Pick<DealEdit, 'folder'>;

const checklistLayers = ['product', 'sector', 'technology'] as const;
const layerLabels = { product: 'Structure', sector: 'Sector', technology: 'Technology' };
function editDealHeader(deal: Deal, input: DealEdit, at: string) {
  const next = { ...deal, updatedAt: at };
  const before: DealHeader = {};
  const said: string[] = [];
  if (input.name !== undefined && input.name !== deal.name) {
    before.name = deal.name;
    next.name = input.name;
    said.push(`Renamed to ${input.name}`);
  }
  if (input.group !== undefined && input.group !== deal.group) {
    before.group = deal.group;
    next.group = input.group;
    said.push(`${next.name} moved to ${GROUP_HEADING[input.group]}`);
  }
  if (input.counterparty !== undefined && input.counterparty !== deal.counterparty) {
    before.counterparty = deal.counterparty;
    next.counterparty = input.counterparty;
    said.push(input.counterparty ? `Counterparty set to ${input.counterparty}` : 'Counterparty cleared');
  }
  editDealLayers(input, next, before, said);
  const relabeled = relabelDealFolder(deal, input.folder);
  if (!relabeled.ok) return relabeled;
  if (relabeled.value) {
    const { old, folders, notice } = relabeled.value;
    before.folder = old;
    next.folders = folders;
    said.push(notice);
  }
  return ok({ next, before, said });
}
function editDealLayers(input: DealEdit, next: Deal, before: DealHeader, said: string[]) {
  for (const layer of checklistLayers) {
    const value = input[layer];
    if (value === undefined || value === next[layer]) continue;
    before[layer] = next[layer];
    next[layer] = value;
    const label = layerLabels[layer];
    said.push(value ? `${label} set to ${value}` : `${label} cleared`);
  }
}

function relabelDealFolder(deal: Deal, input?: DealEdit['folder']) {
  if (!input) return ok(null);
  const { path, label } = input;
  const folder = deal.folders.find((entry) => entry.path === path);
  if (!folder) return fail(notFound('That folder is not on this deal'));
  if (folder.label === label) return ok(null);
  return ok({
    old: { path, label: folder.label },
    folders: deal.folders.map((entry) => entry.path === path ? { ...entry, label } : entry),
    notice: label ? `Folder labeled ${label}` : 'Folder label cleared',
  });
}
// #1739: Explicit toggles and a swap both contribute to the same prospective checklist writes.
function editChecklist(state: State, deal: Deal, next: Deal, before: DealHeader, input: DealEdit, ctx: PlanCtx) {
  const changed = checklistLayers.some((layer) => layer in before && !namesMatch(next[layer], deal[layer]));
  const layerChanged = changed && state.dealLoad[deal.id] === 'loaded';
  const added = layerChanged ? addItems(state, deal.id, missingItems(state, next), ctx) : { upserts: [], ids: [] };
  const swap = input.swap && layerChanged ? swapItems(state, deal, next, before) : { off: [], on: [] };
  const offIds = [...new Set([...(input.itemsOff ?? []), ...swap.off])];
  const onIds = [...new Set([...(input.itemsOn ?? []), ...swap.on])];
  const off = setOff(state, offIds, true, ctx, new Set([...(input.offBySwap ?? []), ...swap.off]));
  if (!off.ok) return off;
  const on = setOff(state, onIds, false, ctx);
  if (!on.ok) return on;
  return ok({ added, off: off.value, on: on.value });
}

function swapItems(state: State, deal: Deal, next: Deal, before: DealHeader) {
  const firm = usableFirm(state);
  const anyVersion = usableFirm(state, true);
  const items = Object.values(state.items).filter((item) => item.dealId === deal.id);
  const off: string[] = [];
  const on: string[] = [];
  for (const layer of checklistLayers) {
    if (!(layer in before)) continue;
    off.push(...leftBehind(anyVersion, items, deal, layer, next[layer]).map(({ id }) => id));
    on.push(...turnedOffIn(firm, items, deal, layer, next[layer]).map(({ id }) => id));
  }
  return { off, on };
}

export const matchesDealName = (typed: string, name: string) => sameName(typed) === sameName(name);

export const DeleteDeal = define({
  name: 'DeleteDeal',
  description: 'Delete a deal and everything filed under it, once its name has been typed to confirm',
  // The window asks twice: the delete-deal dialog (src/ui/dialogs.tsx, mounted in src/ui/app.tsx)
  confirms: true,
  // `seen`: what this PC had taken in when the person began deleting (Repository.seen): work from another PC that arrives
  // while they confirm was never in front of them, so that PC keeps it
  input: z.object({
    dealId: DealId,
    typedName: z.string().describe('The deal\'s name as the person typed it to confirm'),
    seen: z.record(z.string(), z.array(z.tuple([z.number(), z.number()]))).optional()
      .describe('What this PC had taken in when the person began deleting, so that later work from another PC is kept'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    if (!typedDeleteNameMatches(input.typedName, d.name)) {
      return fail(rejected('Type the deal name exactly to delete it'));
    }
    const tomb = Tombstone.parse({ kind: 'deal', dealId: d.id, id: d.id, title: d.name, at: ctx.at, actor: ctx.actor, snapshot: d });
    return ok({
      dealId: d.id,
      upserts: [{ kind: 'tombstone', record: tomb, expectedRev: null }],
      removes: [{ kind: 'deal', id: d.id, rev: d.rev }, ...Object.values(state.members).filter((m) => m.dealId === d.id).map((m) => ({ kind: 'member' as const, id: m.id, rev: m.rev }))],   // and it leaves everyone's list
      // what the dialog promises: its findings, its Q&A log and their history go with it. A person confirmed twice; there is no Undo.
      purgeDeal: d.id,
      ...(input.seen ? { seen: input.seen } : {}),
      index: { dealId: '_', remove: [{ kind: 'deal', id: d.id }], add: [{ kind: 'tombstone', id: d.id }] },
      audit: [],
      message: `${d.name} deleted`,
    });
  },
});
