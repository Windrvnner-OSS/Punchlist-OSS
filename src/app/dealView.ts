import type { Deal } from '../domain/model';
import { wordStartMatcher } from '../domain/words';
import { isMine } from './commands/members';
import type { State } from './state';

type DealState = Pick<State, 'deals' | 'members' | 'user'>;

function newestFirst(a: Deal, b: Deal) {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

/** The available-deal search lists nonmembers first, newest first within each group. */
export function dealRows(state: DealState, query = '') {
  const matches = wordStartMatcher(query);
  const rows = Object.values(state.deals).map((deal) => ({ deal, mine: isMine(state, deal.id) }));
  return rows.filter(({ deal }) => matches(deal.name) || matches(deal.counterparty))
    .sort((a, b) => Number(a.mine) - Number(b.mine) || newestFirst(a.deal, b.deal));
}
