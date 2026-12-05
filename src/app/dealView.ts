import type { Deal, Operation } from '../domain/model';
import { wordStartMatcher } from '../domain/words';
import { GROUP_HEADING } from './commands/deals';
import { isMine } from './commands/members';
import { indexingTotals } from './dealCounts';
import { indexingStopped } from './indexing';
import { isCorrelatedQaImport } from './qaImport';
import type { State } from './state';

type DealState = Pick<State, 'deals' | 'members' | 'user'>;

function newestFirst(a: Deal, b: Deal) {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

export const hasTeamDeals = (state: Pick<State, 'deals'>) => Object.keys(state.deals).length > 0;

/** Home's example rotation uses the original deal order. Both lists show their newest entries first. */
export function dealRows(state: DealState, view: 'add' | 'rail' | 'home', query = '') {
  const matches = wordStartMatcher(query);
  const rows = Object.values(state.deals).map((deal) => ({ deal, mine: isMine(state, deal.id) }));
  if (view === 'add') {
    return rows.filter(({ deal }) => matches(`${deal.name} ${deal.counterparty}`))
      .sort((a, b) => Number(a.mine) - Number(b.mine) || newestFirst(a.deal, b.deal));
  }
  const mine = rows.filter((row) => row.mine);
  return view === 'rail' ? mine.sort((a, b) => newestFirst(a.deal, b.deal)) : mine;
}

export type DealFact =
  | string
  | { kind: 'indexing'; stalled: boolean; indexed: number }
  | { kind: 'folders'; count: number };

/** The facts shown beside the deal breadcrumb, in reading order. */
export function dealFacts(
  state: Pick<State, 'indexing' | 'ui'>,
  deal: Pick<Deal, 'id' | 'stage' | 'target' | 'side' | 'milestone' | 'folders'>,
): DealFact[] {
  const { folders, indexed } = indexingTotals(state, deal);
  const facts: DealFact[] = [];
  if (deal.target) facts.push(deal.target);
  if (deal.side) facts.push(deal.side);
  if (deal.stage === 'indexing') facts.push({ kind: 'indexing', stalled: indexingStopped(state, deal), indexed });
  if (deal.milestone) facts.push(deal.milestone);
  if (folders) facts.push({ kind: 'folders', count: folders });
  return facts;
}

const GROUPS = ['live', 'monitor', 'pitch', 'closed'] as const;

export function railDealGroups(state: DealState) {
  const deals = dealRows(state, 'rail').map(({ deal }) => deal);
  return GROUPS.map((group) => ({
    group, label: GROUP_HEADING[group], deals: deals.filter((deal) => deal.group === group),
  }));
}

export function isInterrupted(op: Operation | undefined) {
  return op?.state === 'interrupted';
}

export function interruptedOperations(state: Pick<State, 'ops'>) {
  return Object.values(state.ops).filter(isInterrupted);
}

const INTERRUPTED_ROWS = 3;

/** Show rotates from the first hidden action. Dismissed actions also count toward the overflow. */
export function interruptedView(
  state: Pick<State, 'ops'> & Partial<Pick<State, 'deals' | 'ui'>>, first: string | undefined, dismissed: string[],
) {
  const dialog = state.ui?.dialog;
  const ops = interruptedOperations(state);
  const covered = dialog?.kind === 'importQa' && state.deals?.[dialog.dealId]
    ? ops.filter((op) => op.dealId === dialog.dealId && isCorrelatedQaImport(op)).map((op) => op.id)
    : [];
  const start = Math.max(0, ops.findIndex((op) => op.id === first));
  const ordered = [...ops.slice(start), ...ops.slice(0, start)];
  const showing = ordered.filter((op) => !dismissed.includes(op.id)).slice(0, INTERRUPTED_ROWS);
  const hidden = ordered.filter((op) => !showing.includes(op));
  return { showing, hidden, covered };
}

export function dismissInterrupted(state: Pick<State, 'ops'>, dismissed: string[], id: string) {
  return [...dismissed.filter((key) => isInterrupted(state.ops[key])), id];
}
