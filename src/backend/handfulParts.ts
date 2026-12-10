import { chained, expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import { causeOf } from './aiFailure';
import { batchOfUnits, splitBatch, type Batch } from './agentBatches';
import type { DocRecord } from './documents';
import { isCutOff, isTooLong } from './limits';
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

function keepEligibleUnits(batch: Batch, items: ChecklistItem[], carry: HandfulCarry) {
  const units = batch.units.filter(({ recs }) => {
    const error = carry.refusal(recs);
    if (error) markOversized(recs, error, items, carry);
    return !error;
  });
  return units.length === batch.units.length ? batch : units.length ? batchOfUnits(units) : undefined;
}

/** Read the leading units and their suffix without flattening a comparison. */
export function readHandfulPart(
  request: Batch, size: HandfulRoom, carry: HandfulCarry, check: ReadHandful, remember: RememberHandful,
) {
  return async (items: ChecklistItem[]): Promise<PartReply<Seen>> => {
    const earlier = new Map(carry.earlier);
    const got = new Map<number, Seen>();
    const cut = new Set<number>();
    const queue = [request];
    for (let pending = queue.shift(); pending; pending = queue.shift()) {
      const batch = keepEligibleUnits(pending, items, carry);
      if (!batch) continue;
      const docs = batch.recs.map(({ rec }) => rec);
      if (docs.length > size.docs && batch.units.length > 1) {
        queue.unshift(...splitBatch(batch));
        continue;
      }
      const active = items.filter(({ id }, index) => !cut.has(index) && (!earlier.has(id) || !got.has(index)
        || docs.some(({ docId }) => carry.planned.get(id)?.has(docId)
          && (carry.explicit || earlier.get(id)?.kind === 'none'))));
      if (!active.length) continue;
      try {
        const reply = collectHandfulPart(active, await check(active, docs, earlier), remember);
        for (const [index, seen] of reply.got) {
          const item = active[index];
          const position = items.indexOf(item);
          const combined = combineOwnLooks(got.get(position), seen);
          earlier.set(item.id, combined);
          got.set(position, combined);
        }
        for (const index of reply.cut ?? []) {
          const position = items.indexOf(active[index]);
          got.delete(position);
          cut.add(position);
        }
      } catch (error) {
        if (!isTooLong(error)) throw error;
        const halves = splitBatch(batch);
        if (!halves.length) {
          const names = docs.map(({ name }) => name).join(', ');
          const provider = (error as { provider?: string }).provider;
          const tagged = Object.assign(chained(`${names}: too long to send`, error), { code: 'doctoolong', provider });
          carry.oversized(batch, tagged);
          markOversized(batch.recs, tagged, active, carry);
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
