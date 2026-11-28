import type { Deal, Operation } from '../domain/model';
import { GROUP_HEADING } from './commands/deals';
import { isMine } from './commands/members';
import { indexingTotals } from './dealCounts';
import { isCorrelatedQaImport } from './qaImport';
import type { State } from './state';

type DealState = Pick<State, 'deals' | 'members' | 'user'>;

function newestFirst(a: Deal, b: Deal) {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

/** Home's example rotation uses the original deal order. Both lists show their newest entries first. */
export function dealRows(state: DealState, view: 'add' | 'rail' | 'home', query = '') {
  const search = query.trim().toLowerCase();
  const rows = Object.values(state.deals).map((deal) => ({ deal, mine: isMine(state, deal.id) }));
  if (view === 'add') {
    return rows.filter(({ deal }) => deal.name.toLowerCase().includes(search)
      || deal.counterparty.toLowerCase().includes(search))
      .sort((a, b) => Number(a.mine) - Number(b.mine) || newestFirst(a.deal, b.deal));
  }
  const mine = rows.filter((row) => row.mine);
  return view === 'rail' ? mine.sort((a, b) => newestFirst(a.deal, b.deal)) : mine;
}

function indexingLabel(stalled: boolean, indexed: number) {
  if (!stalled) return 'Indexing';
  return indexed ? 'Indexing stopped' : 'Indexing not started';
}

/** The facts shown beside the deal breadcrumb. */
export function dealFacts(
  state: Pick<State, 'indexing' | 'ui'>,
  deal: Pick<Deal, 'id' | 'stage' | 'target' | 'side' | 'milestone' | 'folders'>,
) {
  const { folders, indexed } = indexingTotals(state, deal);
  const indexing = deal.stage === 'indexing' ? indexingLabel(state.ui.indexStalled.includes(deal.id), indexed) : '';
  const folderLabel = folders ? `${folders} folder${folders > 1 ? 's' : ''}` : '';
  return [deal.target, deal.side, indexing, deal.milestone, folderLabel].filter(Boolean);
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
