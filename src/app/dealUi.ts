import { isMine } from './commands/members';
import type { State } from './state';

export function myDeals(state: Pick<State, 'deals' | 'members' | 'user'>) {
  return Object.values(state.deals).filter((deal) => isMine(state, deal.id));
}

/** The deals named exactly `named`: nothing is folded or stripped, so "Harbor" and "harbor" differ (#1054). */
export const dealsNamed = <T extends { name: string }>(deals: T[], named: string): T[] =>
  deals.filter((deal) => deal.name === named);
