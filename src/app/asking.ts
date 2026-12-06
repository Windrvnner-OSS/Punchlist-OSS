import type { Finding } from '../domain/model';
import { workstreamFor } from '../domain/workstreams';
import type { NamedItem, State } from './state';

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

export function findingAskTarget(
  state: Pick<State, 'items'>, finding: Finding, item: NamedItem | null,
) {
  const block = askBlock(finding.status, !!item?.off);
  return {
    why: block ? FINDING_BLOCK_WORDS[block] : null,
    links: {
      workstream: workstreamFor(finding.dealId, state.items[finding.itemId ?? item?.id ?? ''], finding),
      linkedFinding: finding.id,
      linkedItem: item?.off ? undefined : item?.id,
    },
  };
}

// #1960: A check row can name the association for a finding without its own item id.
export function checkedItemIdsByFinding(rows: State['checklists'][string]) {
  const ids = new Map<string, string>();
  if (!Array.isArray(rows)) return ids;
  for (const row of rows) {
    if (row.findingId && !ids.has(row.findingId)) ids.set(row.findingId, row.id);
  }
  return ids;
}
