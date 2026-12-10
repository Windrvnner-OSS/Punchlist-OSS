import type { Source } from '../domain/model';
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
