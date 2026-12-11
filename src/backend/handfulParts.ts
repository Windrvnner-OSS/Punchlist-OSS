import { chained, expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import { causeOf } from './aiFailure';
import { batchOfUnits, splitBatch, type Batch } from './agentBatches';
import type { DocRecord } from './documents';
import { isCutOff, isTooLong } from './limits';
import { isGenericRefusal } from './modelError';
import { combineOwnLooks, finishHandfuls, markCutItems, weakOne, type Checked, type Seen } from './ownReads';
import type { PartReply, PartsDone } from './parts';

/** Shared sizing state for a checklist handful. */
export type HandfulRoom = { docs: number; items: number; stuck: number; whole?: boolean };
/** Check a single handful of items against its documents. */
export type ReadHandful = (
  items: ChecklistItem[], docs: DocRecord[], earlier: ReadonlyMap<string, Seen>,
) => Promise<Checked>;
/** Keep the reply from a single handful. */
export type RememberHandful = (items: ChecklistItem[], seen: NonNullable<Checked>) => void;

export type HandfulCarry = {
  planned: ReadonlyMap<string, ReadonlySet<string>>;
  earlier?: ReadonlyMap<string, Seen>;
  required?: ReadonlyMap<string, ReadonlySet<string>>;
  sent: (batch: Batch, active: ChecklistItem[]) => void;
  oversized: (batch: Batch, error: Error) => void;
  refusal: (records: Batch['recs']) => Error | undefined;
  failed: Map<string, Error>;
  completedOnStop: Map<ChecklistItem, Seen>;
  recheckCarry?: (seen: Map<string, Seen>, rows: readonly ChecklistItem[]) => Promise<void>;
};

/** #417: A refusal belongs to the request, not to the clean draft it was sent with. */
function markOversized(
  records: Batch['recs'], error: Error, items: ChecklistItem[], carry: HandfulCarry,
) {
  const requested = records.at(-1)!.rec.docId;
  for (const { id } of items) {
    if (carry.planned.get(id)?.has(requested)) carry.failed.set(id, error);
  }
}

type Unit = Batch['units'][number] & { independentClean?: true };

function wantsUnit(unit: Unit, chosen: ReadonlySet<string> | undefined) {
  return chosen?.has(unit.recs.at(-1)!.rec.docId);
}

/** #417: A refused comparison does not consume another row's independent clean draft. */
function independentClean(
  unit: Unit, items: ChecklistItem[], carry: HandfulCarry, replacements: Map<Unit, Unit>,
) {
  if (unit.recs.length !== 2) return;
  const [clean] = unit.recs;
  const standalone = replacements.get(unit) ?? {
    at: unit.at, recs: [clean], independentClean: true,
  };
  replacements.set(unit, standalone);
  return items.some((item) => wantsUnit(standalone, carry.planned.get(item.id))) ? standalone : undefined;
}

function projectUnits(batch: Batch, units: Unit[]) {
  if (units.length === batch.units.length && units.every((unit, index) => unit === batch.units[index])) return batch;
  return units.length ? batchOfUnits(units) : undefined;
}

function keepEligibleUnits(batch: Batch, items: ChecklistItem[], carry: HandfulCarry, replacements: Map<Unit, Unit>) {
  const units = batch.units.flatMap((unit) => {
    const error = carry.refusal(unit.recs);
    if (!error) return [unit];
    markOversized(unit.recs, error, items, carry);
    const clean = independentClean(unit, items, carry, replacements);
    return clean && !carry.refusal(clean.recs) ? [clean] : [];
  });
  return projectUnits(batch, units);
}

function wantsMore(
  item: ChecklistItem, seen: Seen, batch: Batch, carry: HandfulCarry, progress: PartProgress,
) {
  const chosen = seen.kind === 'none' ? carry.planned.get(item.id) : carry.required?.get(item.id);
  const previous = progress.get(item)?.units ?? [];
  return batch.units.some((unit: Unit) => {
    if (unit.independentClean) return wantsUnit(unit, carry.planned.get(item.id));
    if (wantsUnit(unit, chosen)) return true;
    if (unit.recs.length !== 2) return false;
    const clean = unit.recs[0].rec.docId;
    return chosen?.has(clean) && ![...previous].some(({ recs }) => recs.some(({ rec }) => rec.docId === clean));
  });
}

/** #417: Preserve completed rows if another row's pending evidence triggers a generic refusal. */
function keepCompletedOnRefusal(
  items: ChecklistItem[], got: Map<number, Seen>, pending: Batch[], carry: HandfulCarry, progress: PartProgress,
) {
  for (const [at, seen] of got) {
    const item = items[at];
    if (!pending.some((batch) => wantsMore(item, seen, batch, carry, progress))) carry.completedOnStop.set(item, seen);
  }
}

type PartProgress = Map<ChecklistItem, { seen: Seen; units: Set<Unit> }>;

function pendingFor(batch: Batch, items: ChecklistItem[], progress: PartProgress) {
  if (!progress.size) return batch;
  const units = batch.units.filter((unit) => items.some((item) => !progress.get(item)?.units.has(unit)));
  return projectUnits(batch, units);
}

function mergeHandfulPart(
  items: ChecklistItem[], active: ChecklistItem[], reply: PartReply<Seen>,
  earlier: Map<string, Seen>, got: Map<number, Seen>, cut: Set<number>, batch: Batch, progress: PartProgress,
) {
  for (const [index, seen] of reply.got) {
    const item = active[index];
    const position = items.indexOf(item);
    const combined = combineOwnLooks(got.get(position), seen);
    earlier.set(item.id, combined);
    got.set(position, combined);
    progress.set(item, { seen: combined, units: new Set([...progress.get(item)?.units ?? [], ...batch.units]) });
  }
  for (const index of reply.cut ?? []) {
    const position = items.indexOf(active[index]);
    got.delete(position);
    cut.add(position);
  }
}

function carryPartProgress(items: ChecklistItem[], earlier: Map<string, Seen>, progress: PartProgress) {
  const got = new Map<number, Seen>();
  items.forEach((item, index) => {
    const previous = progress.get(item);
    if (!previous) return;
    earlier.set(item.id, previous.seen);
    got.set(index, previous.seen);
  });
  return got;
}

type PartState = {
  items: ChecklistItem[];
  earlier: Map<string, Seen>;
  got: Map<number, Seen>;
  cut: Set<number>;
  progress: PartProgress;
  replacements: Map<Unit, Unit>;
  queue: Batch[];
};

function heldQueuedCarry(reply: Seen | undefined) {
  return reply?.kind === 'weak' && reply.away;
}

function activeRows(batch: Batch, carry: HandfulCarry, state: PartState) {
  return state.items.filter((item, index) => {
    const seen = state.got.get(index);
    if (state.cut.has(index)) return false;
    if (carry.recheckCarry && heldQueuedCarry(seen)) return false;
    if (seen && !wantsMore(item, seen, batch, carry, state.progress)) return false;
    return batch.units.some((unit: Unit) => !state.progress.get(item)?.units.has(unit)
      && (!unit.independentClean || wantsUnit(unit, carry.planned.get(item.id))));
  });
}

/** #417: Retry a refused request in ordered halves without breaking a comparison unit. */
function splitRequest(batch: Batch, size: HandfulRoom, queue: Batch[], error: unknown) {
  const halves = splitBatch(batch);
  if (!halves.length) return false;
  expected(error, 'toolong');
  queue.unshift(...halves);
  size.docs = halves[0].recs.length;
  return true;
}

/** #417: A terminal comparison refusal can leave an independently chosen clean draft to read. */
function keepOversizedRequest(
  batch: Batch, error: unknown, active: ChecklistItem[], carry: HandfulCarry, state: PartState,
) {
  const names = batch.recs.map(({ rec }) => rec.name).join(', ');
  const provider = (error as { provider?: string }).provider;
  const tagged = Object.assign(chained(`${names}: too long to send`, error), { code: 'doctoolong', provider });
  carry.oversized(batch, tagged);
  markOversized(batch.recs, tagged, active, carry);
  const clean = independentClean(batch.units[0], state.items, carry, state.replacements);
  if (clean) state.queue.unshift(batchOfUnits([clean]));
}

function handleRequestFailure(
  error: unknown, batch: Batch, active: ChecklistItem[], size: HandfulRoom, carry: HandfulCarry, state: PartState,
) {
  if (isTooLong(error)) {
    if (!splitRequest(batch, size, state.queue, error)) keepOversizedRequest(batch, error, active, carry, state);
    return;
  }
  if (isGenericRefusal(error)) {
    keepCompletedOnRefusal(state.items, state.got, [batch, ...state.queue], carry, state.progress);
  }
  throw error;
}

function keepRequiredTail(carry: HandfulCarry, { items, got, cut }: PartState) {
  items.forEach(({ id }, index) => {
    const error = carry.failed.get(id);
    if (error && carry.required?.has(id) && !got.has(index) && !cut.has(index)) {
      got.set(index, { ...weakOne, last: true, reason: causeOf(error) });
    }
  });
}

/** #417: A recovered independent clean cannot ride in a request sent to other rows. */
function isolateIndependentUnit(batch: Batch, queue: Batch[]) {
  if (batch.units.length < 2) return false;
  const index = batch.units.findIndex((unit: Unit) => unit.independentClean === true);
  if (index < 0) return false;
  const before = batch.units.slice(0, index);
  const separate = batch.units.slice(index, index + 1);
  const after = batch.units.slice(index + 1);
  queue.unshift(...[before, separate, after].filter((units) => units.length).map(batchOfUnits));
  return true;
}

/** #417: Invalidate the queued verdict as well as the carried one before using either again. */
async function reconcileQueuedCarry(carry: HandfulCarry, state: PartState, rows: ChecklistItem[]) {
  if (!carry.recheckCarry) return;
  await carry.recheckCarry(state.earlier, rows);
  state.items.forEach((item, index) => {
    const reply = state.earlier.get(item.id);
    if (reply?.kind !== 'weak' || !reply.away) return;
    state.got.set(index, reply);
    const prior = state.progress.get(item);
    if (prior) prior.seen = reply;
  });
}

async function readQueuedBatch(
  pending: Batch, size: HandfulRoom, carry: HandfulCarry, state: PartState,
  check: ReadHandful, remember: RememberHandful,
) {
  const { items, progress, replacements, queue, earlier, got, cut } = state;
  const unread = pendingFor(pending, items, progress);
  const batch = unread && keepEligibleUnits(unread, items, carry, replacements);
  if (!batch || isolateIndependentUnit(batch, queue)) return;
  if (batch.recs.length > size.docs && batch.units.length > 1) {
    queue.unshift(...splitBatch(batch));
    return;
  }
  let active = activeRows(batch, carry, state);
  if (carry.recheckCarry) {
    await reconcileQueuedCarry(carry, state, active);
    active = active.filter(({ id }) => !heldQueuedCarry(state.earlier.get(id)));
  }
  if (!active.length) return;
  carry.sent(batch, active);
  try {
    const docs = batch.recs.map(({ rec }) => rec);
    const reply = collectHandfulPart(active, await check(active, docs, earlier), remember);
    mergeHandfulPart(items, active, reply, earlier, got, cut, batch, progress);
  } catch (error) {
    handleRequestFailure(error, batch, active, size, carry, state);
  }
}

/** Read the leading units and their suffix without flattening a comparison. */
export function readHandfulPart(
  request: Batch, size: HandfulRoom, carry: HandfulCarry, check: ReadHandful, remember: RememberHandful,
) {
  const progress: PartProgress = new Map();
  const replacements = new Map<Unit, Unit>();
  return async (items: ChecklistItem[]): Promise<PartReply<Seen>> => {
    const earlier = new Map(carry.earlier);
    const got = carryPartProgress(items, earlier, progress);
    const cut = new Set<number>();
    const queue = [request];
    const state: PartState = { items, earlier, got, cut, progress, replacements, queue };
    for (let pending = queue.shift(); pending; pending = queue.shift()) {
      await readQueuedBatch(pending, size, carry, state, check, remember);
    }
    keepRequiredTail(carry, state);
    return { got, ...(cut.size ? { cut: [...cut] } : {}) };
  };
}

/** Collect completed replies by their original item indices. */
export function collectHandfulPart(
  items: ChecklistItem[], seen: Checked, remember: (items: ChecklistItem[], seen: NonNullable<Checked>) => void,
): PartReply<Seen> {
  if (!seen) return { got: new Map() };
  remember(items, seen);
  const got = new Map(items.flatMap(({ id }, index) => seen.has(id) ? [[index, seen.get(id)!]] : []));
  const cut = seen.cut?.map((item) => items.indexOf(item));
  return { got, ...(cut ? { cut } : {}) };
}

/** Finish the available replies and mark items affected by the stop. */
export function finishStoppedHandfuls(
  items: ChecklistItem[], done: PartsDone<Seen>, terminal: boolean, out: Map<string, Seen>, open: Map<string, Seen>,
) {
  if (terminal) {
    const reason = causeOf(done.stopped);
    for (const item of items) if (!out.has(item.id)) out.set(item.id, { ...weakOne, last: true, reason });
  } else if (isCutOff(done.stopped)) {
    markCutItems(items, done, out, open);
  } else if (done.stopped !== undefined) {
    for (const item of items) if (!out.has(item.id)) open.delete(item.id);
  }
  return finishHandfuls(items, out, open);
}
