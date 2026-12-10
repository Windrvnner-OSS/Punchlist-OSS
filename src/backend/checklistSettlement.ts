import type { Source } from '../domain/model';
import type { BatchResult } from './agentCheck';
import { itemsWithChecklistEvidence } from './checklistEvidence';
import { checklistRefusal } from './checklistRunState';
import type { DocRecord } from './documents';
import type { ChecklistItem } from './ai';
import type { Seen } from './ownReads';

type SettleReply = (it: ChecklistItem, reply: Seen, last: boolean) => Promise<boolean>;
type ChecklistSettlementDependencies = {
  accept: (reply: Seen) => Promise<Seen>;
  missingArrival: (it: ChecklistItem) => boolean | undefined;
  leaveForArrival: (it: ChecklistItem) => Promise<void>;
  pass: (it: ChecklistItem, where: Source[]) => Promise<void>;
  raise: (it: ChecklistItem, reply: Extract<Seen, { kind: 'finding' }>) => Promise<void>;
  needs: Map<string, string>;
  gap: (it: ChecklistItem) => Promise<void>;
  weak: (it: ChecklistItem, reply: Extract<Seen, { kind: 'weak' }>) => Promise<void>;
};

export function makeSettleReply(deps: ChecklistSettlementDependencies): SettleReply {
  return async (it, reply, last) => {
    reply = await deps.accept(reply);
    if (reply.kind !== 'weak' && deps.missingArrival(it)) {
      await deps.leaveForArrival(it);
    } else if (reply.kind === 'ok') {
      await deps.pass(it, reply.where);
    } else if (reply.kind === 'finding') {
      await deps.raise(it, reply);
    } else if (reply.kind === 'none') {
      deps.needs.set(it.id, reply.need);
      if (!last) return true;
      await deps.gap(it);
    } else {
      await deps.weak(it, reply);
    }
    return false;
  };
}

type PlaceChecklistBatch = (part: ChecklistItem[], out: Map<string, BatchResult>) => Promise<void>;
type ChecklistPlacementDependencies = {
  keep: (it: ChecklistItem, why: string) => Promise<void>;
  trail: Map<string, Exclude<BatchResult, { kind: 'weak' }>['trail']>;
  gap: (it: ChecklistItem, reply: Extract<BatchResult, { kind: 'gap' }>) => Promise<void>;
  select: (it: ChecklistItem, ids: string[]) => DocRecord[];
  settle: (items: ChecklistItem[], selected: Map<string, DocRecord[]>) => Promise<ChecklistItem[]>;
};

export function makePlaceChecklistBatch(deps: ChecklistPlacementDependencies): PlaceChecklistBatch {
  return async (part, out) => {
    const selected = new Map<string, DocRecord[]>();
    for (const it of part) {
      const r = out.get(it.id)!;
      if (r.kind === 'weak') {
        if (!checklistRefusal()) await deps.keep(it, r.why);
        continue;
      }
      deps.trail.set(it.id, r.trail);
      if (r.kind === 'gap') {
        await deps.gap(it, r);
        continue;
      }
      const ids = r.where.map(({ docId }) => docId);
      selected.set(it.id, deps.select(it, ids));
    }
    await deps.settle(itemsWithChecklistEvidence(part, selected), selected);
  };
}
