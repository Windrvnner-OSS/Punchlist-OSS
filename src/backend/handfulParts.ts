import { chained, expected } from '../domain/errors';
import type { ChecklistItem } from './ai';
import { causeOf } from './aiFailure';
import { leadingEvidenceHalf } from './comparisonEvidence';
import type { DocRecord } from './documents';
import { isCutOff, isTooLong } from './limits';
import { finishHandfuls, markCutItems, weakOne, type Checked, type Seen } from './ownReads';
import type { PartReply, PartsDone } from './parts';

/** Shared sizing state for a checklist handful. */
export type HandfulRoom = { docs: number; items: number; stuck: number; whole?: boolean };
/** Check a single handful of items against its documents. */
export type ReadHandful = (items: ChecklistItem[], docs: DocRecord[]) => Promise<Checked>;
/** Keep the reply from a single handful. */
export type RememberHandful = (items: ChecklistItem[], seen: NonNullable<Checked>) => void;

/** Read a checklist part, shrinking the document batch if it is too long. */
export function readHandfulPart(
  batch: { docs: DocRecord[] }, clean: Map<string, DocRecord>, size: HandfulRoom,
  check: ReadHandful, remember: RememberHandful,
) {
  return async (items: ChecklistItem[]): Promise<PartReply<Seen>> => {
    for (;;) {
      try {
        return collectHandfulPart(items, await check(items, batch.docs), remember);
      } catch (error) {
        if (!isTooLong(error)) throw error;
        const half = leadingEvidenceHalf(batch.docs, clean);
        if (!half.length) {
          const names = batch.docs.map(({ name }) => name).join(', ');
          throw Object.assign(chained(`${names}: too long to send`, error), { code: 'doctoolong' });
        }
        expected(error, 'toolong');
        batch.docs = half;
        size.docs = half.length;
      }
    }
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
