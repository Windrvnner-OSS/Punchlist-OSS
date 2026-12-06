import type { Finding } from '../domain/model';
import type { NamedItem, State } from './state';
import { workstreamFor } from './checklistWorkstream';

type AskBlock = 'closed-finding' | 'off-item';
const FINDING_BLOCK_WORDS: Record<AskBlock, string> = {
  'closed-finding': 'This finding is closed',
  'off-item': 'Its checklist item is turned off',
};

/** A new linked question is for an open finding or a gap on an active item. */
export function askBlock(status: Finding['status'] | undefined, itemOff: boolean): AskBlock | null {
  if (status === 'closed') return 'closed-finding';
  return itemOff ? 'off-item' : null;
}

export function findingAskTarget(state: Pick<State, 'items'>, finding: Finding, item: NamedItem | null) {
  const block = askBlock(finding.status, !!item?.off);
  return {
    why: block ? FINDING_BLOCK_WORDS[block] : null,
    links: {
      workstream: workstreamFor(state, finding.dealId, item?.id, finding),
      linkedFinding: finding.id,
      linkedItem: item?.off ? undefined : item?.id,
    },
  };
}
