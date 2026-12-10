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
  explicit: boolean;
  oversized: (batch: Batch, error: Error) => void;
  refusal: (records: Batch['recs']) => Error | undefined;
  failed: Map<string, Error>;
  completedOnStop: Map<ChecklistItem, Seen>;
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

type Unit = Batch['units'][number] & { independentOf?: string };

function wantsUnit(item: ChecklistItem, unit: Unit, carry: HandfulCarry) {
  const chosen = carry.planned.get(item.id);
  return chosen?.has(unit.recs.at(-1)!.rec.docId) && (!unit.independentOf || !chosen.has(unit.independentOf));
}

/** #417: A refused comparison does not consume another row's independent clean draft. */
function independentClean(
  unit: Unit, items: ChecklistItem[], carry: HandfulCarry, replacements: Map<Unit, Unit>,
) {
  if (unit.recs.length !== 2) return;
  const [clean, comparison] = unit.recs;
  const standalone = replacements.get(unit) ?? {
    at: unit.at, recs: [clean], independentOf: comparison.rec.docId,
  };
  replacements.set(unit, standalone);
  return items.some((item) => wantsUnit(item, standalone, carry)) ? standalone : undefined;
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

function wantsMore(item: ChecklistItem, batch: Batch, carry: HandfulCarry, progress: PartProgress) {
  const chosen = carry.planned.get(item.id);
  const previous = progress.get(item)?.units ?? [];
  return batch.units.some((unit) => {
    if (wantsUnit(item, unit, carry)) return true;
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
    if (!pending.some((batch) => wantsMore(item, batch, carry, progress))) carry.completedOnStop.set(item, seen);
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
    for (let pending = queue.shift(); pending; pending = queue.shift()) {
      const unread = pendingFor(pending, items, progress);
      const batch = unread && keepEligibleUnits(unread, items, carry, replacements);
      if (!batch) continue;
      const docs = batch.recs.map(({ rec }) => rec);
      if (docs.length > size.docs && batch.units.length > 1) {
        queue.unshift(...splitBatch(batch));
        continue;
      }
      const active = items.filter((item, index) => {
        const seen = got.get(index);
        const needsUnit = batch.units.some((unit: Unit) => !progress.get(item)?.units.has(unit)
          && (!unit.independentOf || wantsUnit(item, unit, carry)));
        return needsUnit && !cut.has(index) && (!seen || ((carry.explicit || seen.kind === 'none') && wantsMore(item, batch, carry, progress)));
      });
      if (!active.length) continue;
      try {
        const reply = collectHandfulPart(active, await check(active, docs, earlier), remember);
        mergeHandfulPart(items, active, reply, earlier, got, cut, batch, progress);
      } catch (error) {
        if (!isTooLong(error)) {
          if (isGenericRefusal(error)) keepCompletedOnRefusal(items, got, [batch, ...queue], carry, progress);
          throw error;
        }
        const halves = splitBatch(batch);
        if (!halves.length) {
          const names = docs.map(({ name }) => name).join(', ');
          const provider = (error as { provider?: string }).provider;
          const tagged = Object.assign(chained(`${names}: too long to send`, error), { code: 'doctoolong', provider });
          carry.oversized(batch, tagged);
          markOversized(batch.recs, tagged, active, carry);
          const clean = independentClean(batch.units[0], items, carry, replacements);
          if (clean) queue.unshift(batchOfUnits([clean]));
          continue;
        }
        expected(error, 'toolong');
        queue.unshift(...halves);
        size.docs = halves[0].recs.length;
      }
    }
    if (carry.explicit) items.forEach(({ id }, index) => {
      const error = carry.failed.get(id);
      if (error && !got.has(index) && !cut.has(index)) {
        got.set(index, { ...weakOne, last: true, reason: causeOf(error) });
      }
    });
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
