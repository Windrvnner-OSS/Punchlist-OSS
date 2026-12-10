import { chained, expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import { causeOf } from './aiFailure';
import { splitBatch, type Batch } from './agentBatches';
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
  excluded: (batch: Batch) => boolean;
  refusal: (batch: Batch) => Error | undefined;
};

function markFailed(
  active: ChecklistItem[], items: ChecklistItem[], batch: Batch, error: Error,
  carry: HandfulCarry, failed: Map<number, Error>,
) {
  const requested = batch.recs.at(-1)!.rec.docId;
  for (const item of active) {
    if (carry.planned.get(item.id)?.has(requested)) failed.set(items.indexOf(item), error);
  }
}

/** Read the leading units and their suffix without flattening a comparison. */
export function readHandfulPart(
  request: Batch, size: HandfulRoom, carry: HandfulCarry, check: ReadHandful, remember: RememberHandful,
) {
  return async (items: ChecklistItem[]): Promise<PartReply<Seen>> => {
    const earlier = new Map(carry.earlier);
    const got = new Map<number, Seen>();
    const cut = new Set<number>();
    const failed = new Map<number, Error>();
    const queue = [request];
    for (let batch = queue.shift(); batch; batch = queue.shift()) {
      if (carry.excluded(batch)) continue;
      const docs = batch.recs.map(({ rec }) => rec);
      if (docs.length > size.docs && batch.units.length > 1) {
        queue.unshift(...splitBatch(batch));
        continue;
      }
      const active = items.filter(({ id }, index) => !cut.has(index) && (!earlier.has(id) || !got.has(index)
        || docs.some(({ docId }) => carry.planned.get(id)?.has(docId)
          && (carry.explicit || earlier.get(id)?.kind === 'none'))));
      if (!active.length) continue;
      const cached = carry.refusal(batch);
      if (cached) {
        markFailed(active, items, batch, cached, carry, failed);
        continue;
      }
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
          markFailed(active, items, batch, tagged, carry, failed);
          continue;
        }
        expected(error, 'toolong');
        queue.unshift(...halves);
        size.docs = halves[0].recs.length;
      }
    }
    if (carry.explicit) for (const [index, error] of failed) {
      if (!got.has(index) && !cut.has(index)) got.set(index, { ...weakOne, last: true, reason: causeOf(error) });
    }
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
