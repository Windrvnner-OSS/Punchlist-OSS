import { key } from '../domain/checklist';
import { byName } from '../domain/order';
import { wordStartMatcher } from '../domain/words';
import { isMine } from './commands/members';
import type { State, UiState } from './state';

const DEAL_UI_DEFAULTS = {
  findingFilter: { status: 'open', workstream: '', reviewed: '' },
  qaFilter: { status: 'open', workstream: '', text: '' },
  checklistFilter: 'all', selectedQuestion: null, selectedChecklist: null,
} as const;

// Each deal starts with its own mutable filters.
export const freshDealUi = () => structuredClone(DEAL_UI_DEFAULTS);
const routeDeal = (route: UiState['route']) => 'dealId' in route ? route.dealId ?? null : null;

/** Rail reads the first deal token on startup, before a full route has been applied. */
export function initialDealFromHash(hash: string): string | null {
  return /d_[0-9A-Za-z]+/.exec(hash)?.[0] ?? null;
}

// list filters and the selected question belong to one deal: moving to another deal starts clean
export function dealUiOnRouteChange(was: UiState['route'], route: UiState['route'], explicit: Partial<UiState> = {}) {
  return routeDeal(was) === routeDeal(route) ? explicit : { ...freshDealUi(), ...explicit };
}

export function myDeals(state: Pick<State, 'deals' | 'members' | 'user'>) {
  return Object.values(state.deals).filter((deal) => isMine(state, deal.id));
}

/** The deals named exactly `named`: nothing is folded or stripped, so "Harbor" and "harbor" differ (#1054). */
export const dealsNamed = <T extends { name: string }>(deals: T[], named: string): T[] =>
  deals.filter((deal) => deal.name === named);

/** A menu of this many lists or more opens with a search box (#1401). */
export const SEARCH_FROM = 9;

export const offersSearch = (names: unknown[]) => names.length >= SEARCH_FROM;

/** The model picker is offered only when there is a choice between models (#1409). */
export function canChooseModel(state: Pick<State, 'models'>) {
  return state.models.length > 1;
}

export function pickNames<T extends { name: string }>(names: T[], query: string, current: string) {
  const currentKey = key(current);
  const known = names.some((entry) => key(entry.name) === currentKey);
  const matches = wordStartMatcher(query);
  const shown = names.filter((entry) => matches(entry.name))
    .sort((a, b) => byName(a.name, b.name));
  return { known, shown };
}
