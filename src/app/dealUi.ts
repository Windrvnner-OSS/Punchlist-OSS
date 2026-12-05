import { isMine } from './commands/members';
import type { State } from './state';

const DEAL_UI_DEFAULTS = {
  findingFilter: { status: 'open', workstream: '', reviewed: '' },
  qaFilter: { status: 'open', workstream: '', text: '' },
  checklistFilter: 'all', selectedQuestion: null, selectedChecklist: null,
} as const;

// Each deal starts with its own mutable filters.
export const freshDealUi = () => structuredClone(DEAL_UI_DEFAULTS);
export function myDeals(state: Pick<State, 'deals' | 'members' | 'user'>) {
  return Object.values(state.deals).filter((deal) => isMine(state, deal.id));
}

/** The deals named exactly `named`: nothing is folded or stripped, so "Harbor" and "harbor" differ (#1054). */
export const dealsNamed = <T extends { name: string }>(deals: T[], named: string): T[] =>
  deals.filter((deal) => deal.name === named);
