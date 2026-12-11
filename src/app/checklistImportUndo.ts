import { z } from 'zod';
import { FirmLayerList, itemId, itemsFor } from '../domain/checklist';
import type { Operation } from '../domain/model';
import { fail, ok, rejected, settled, type Result } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { define } from './command';
import { BringInList, SetItemsOff, usableFirm } from './commands/checklist';
import { Undo, undoRefusal } from './commands/undo';
import type { Store } from './store';

const importedList = z.object({ list: FirmLayerList.pick({ layer: true, name: true }) });

// #560: Use the original list name even if that list is no longer available.
function undoListRefusal(operation: Operation) {
  const input = importedList.safeParse(operation.input);
  const list = input.success ? input.data.list : undefined;
  const label = list && list.layer !== 'broad' ? `the “${list.name}” list` : 'the list';
  const [id] = operation.targets;
  return fail(undoRefusal(operation.command, `${label} (${id}) changed since`, operation.input));
}

function revertedRecords(store: Store, opId: string) {
  return Object.keys(store.get().ops[opId]?.results ?? {}).map((key) => key.slice(key.indexOf('/') + 1));
}

async function undoList(store: Store, operation: Operation) {
  const [id] = operation.targets;
  const rev = operation.results?.[`firmList/${id}`]?.rev;
  if (rev === undefined) return undoListRefusal(operation);
  // Check the shared revision before creating the journal entry for the inverse.
  const checked = await settled(() => store.services.repo.transaction({
    writes: [], expects: [{ kind: 'firmList', id, rev }],
  }));
  if (!checked.ok) {
    if (checked.error.kind !== 'conflict') return checked;
    noted(checked.error, `checking a checklist import before Undo (${id}, operation ${operation.id})`);
  }
  const got = await settled(() => store.services.repo.get('firmList', id));
  if (!got.ok) return got;
  // Identical concurrent imports appear as one version. Reverting it would also undo the other import.
  if (got.value?.alike?.some((version) => !version.here)) {
    return fail(undoRefusal(BringInList.name, `the same list (${id}) was also imported elsewhere`, operation.input));
  }
  if (!checked.ok || !got.value || got.value.conflict?.length) {
    return undoListRefusal(operation);
  }
  const result = await store.dispatch(Undo, { opId: operation.id }, { quiet: true });
  if (result.ok) return ok(revertedRecords(store, result.value.opId));
  if (result.error.kind !== 'conflict' || result.error.recordId !== id) return result;
  noted(result.error, `undoing a checklist import (${id}, operation ${operation.id})`);
  return undoListRefusal(operation);
}

// #1739: Items held by another list stay on throughout the inverse transaction.
const keepHeldItems: typeof SetItemsOff = {
  ...SetItemsOff,
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return SetItemsOff.plan(state, input, ctx);
    const held = new Set(itemsFor(usableFirm(state), deal).map((wanted) => itemId(deal.id, wanted.text)));
    return SetItemsOff.plan(state, { ...input, off: input.off.filter((id) => !held.has(id)) }, ctx);
  },
};

export const undoKeepingHeldItems = define({
  ...Undo,
  input: z.intersection(Undo.input, z.object({ checklistImport: z.literal(true) })),
  plan(state, input, ctx) {
    const commands = new Map(ctx.commands).set(SetItemsOff.name, keepHeldItems);
    return Undo.plan(state, input, { ...ctx, commands });
  },
});

async function undoDeal(store: Store, operation: Operation) {
  const deal = operation.dealId ? store.get().deals[operation.dealId] : undefined;
  if (!deal) return { records: [], left: operation.dealId ?? 'the firm’s checklist' };
  await store.loadDeal(deal.id, { gaps: false, recordsOnly: true });
  if (store.get().dealLoad[deal.id] !== 'loaded') return { records: [], left: deal.name };
  const result = await store.dispatch(undoKeepingHeldItems, {
    opId: operation.id, checklistImport: true,
  }, { quiet: true });
  if (!result.ok) {
    // #1739: Leave this deal alone and continue undoing the other deals.
    noted(result.error, `undoing checklist import changes in “${deal.name}” (${deal.id})`);
    return { records: [], left: deal.name };
  }
  return { records: revertedRecords(store, result.value.opId) };
}

const HANDLE_SEPARATOR = ',';
const badHandle = 'Use the handle returned by the checklist import';

/** The one handle a checklist import returns: every operation it wrote, list first, then each deal (#1739). */
export const importHandle = (opIds: string[]) => opIds.join(HANDLE_SEPARATOR);

/** The operations a handle names; an empty handle names none. A blank or repeated part is refused. */
export function handleOperations(handle: string): Result<string[]> {
  if (!handle) return ok([]);
  const parts = handle.split(HANDLE_SEPARATOR);
  return parts.some((part) => !part) || new Set(parts).size !== parts.length
    ? fail(rejected(`${badHandle} (${handle})`)) : ok(parts);
}

function importOperations(store: Store, handles: string[]) {
  const lists: Operation[] = [];
  const deals: Operation[] = [];
  for (const handle of new Set(handles)) {
    const operation = store.get().ops[handle];
    if (!operation) return fail(rejected(`${badHandle} (${handle})`));
    if (operation.command === 'BringInList') lists.push(operation);
    else if (operation.command === 'AddDealItems' || operation.command === 'RegroupDealItems') deals.push(operation);
    else return fail(rejected(`Use only handles returned by the checklist import (${handle})`));
  }
  if (lists.length > 1) {
    const ids = lists.map(({ id }) => id).join(', ');
    return fail(rejected(`Use the handles from one checklist import at a time (${ids})`));
  }
  return ok({ list: lists[0], deals });
}

/** #1739: Revert the list first, then take back deal operations in reverse order where they are still current. */
export async function undoChecklistImport(store: Store, handles: string[]) {
  const operations = importOperations(store, handles);
  if (!operations.ok) return operations;
  const { list, deals } = operations.value;
  const reverted = list ? await undoList(store, list) : ok<string[]>([]);
  if (!reverted.ok) return reverted;
  const records = new Set(reverted.value);
  const left = new Set<string>();
  for (const deal of deals.reverse()) {
    const result = await undoDeal(store, deal);
    for (const id of result.records) records.add(id);
    if (result.left) left.add(result.left);
  }
  return ok({ reverted: { label: 'Checklist import', records: [...records], count: records.size }, left: [...left] });
}
