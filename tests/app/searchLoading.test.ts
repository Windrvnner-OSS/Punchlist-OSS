// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { isWholeSearchPlace, loadAllForSearch, ownDealsLoading } from '../../src/app/search';
import { initialState } from '../../src/app/state';
import { fail } from '../../src/domain/result';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { derivedId } from '../../src/domain/derivedId';
import { firstMember } from '../../src/domain/model';
import { scaleMemoInput } from '../fixtures/memoScale';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';

it('waits for just the deals in My Deals that are unvisited or loading', () => {
  const state = initialState();
  const { deal } = scaleMemoInput;
  const deals = PORTFOLIO_ASSETS.map((asset) => ({
    ...deal, id: derivedId('d', [asset]), name: `Project ${asset}`,
  }));
  state.deals = Object.fromEntries(deals.map((entry) => [entry.id, entry]));
  const [loading, unvisited, loaded, failed, removed, teammate] = deals;
  const user = { name: 'Reviewer', initials: 'R' };
  for (const { id } of [loading, unvisited, loaded, failed, removed]) {
    const member = firstMember(id, user.name, deal.createdAt);
    state.members[member.id] = { ...member, on: id !== removed.id };
  }
  const other = firstMember(teammate.id, 'Colleague', deal.createdAt);
  state.members[other.id] = other;
  state.dealLoad = {
    [loading.id]: 'loading', [loaded.id]: 'loaded', [failed.id]: 'failed',
    [removed.id]: 'loading', [teammate.id]: 'loading',
  };
  expect(ownDealsLoading(state)).toBe(false);

  state.user = user;
  expect(ownDealsLoading(state)).toBe(true);
  state.dealLoad[loading.id] = 'loaded';
  expect(ownDealsLoading(state)).toBe(true);
  state.dealLoad[unvisited.id] = 'loading';
  expect(ownDealsLoading(state)).toBe(true);
  state.dealLoad[unvisited.id] = 'failed';
  expect(ownDealsLoading(state)).toBe(false);
  delete state.deals[unvisited.id];
  state.dealLoad[unvisited.id] = 'loading';
  expect(ownDealsLoading(state)).toBe(false);
});

it('keeps question numbers and page ranges whole in search results', () => {
  for (const place of ['Q12', 'p. 4', 'pp. 1120-1185', 'pages 3, 7']) expect(isWholeSearchPlace(place)).toBe(true);
  expect(isWholeSearchPlace('Revenue!D14')).toBe(false);
});

it('reports that search is incomplete when a deal could not be read', async () => {
  const app = recoveryApp();
  try {
    await recoveryDeal(app);
    const reopened = recoveryApp(app.saved);
    try {
      await reopened.store.boot();
      const list = reopened.repo.list.bind(reopened.repo);
      vi.spyOn(reopened.repo, 'list').mockImplementation((kind, dealId) => kind === 'question'
        ? Promise.resolve(fail({ kind: 'failed', message: 'Questions unavailable' })) : list(kind, dealId));
      await loadAllForSearch(reopened.store);
      const toasts = reopened.store.get().ui.toasts;
      expect(toasts.at(-1)?.text).toBe('Search is incomplete because some records could not be read.');
    } finally {
      reopened.store.closing();
      await reopened.repo.close();
    }
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});
