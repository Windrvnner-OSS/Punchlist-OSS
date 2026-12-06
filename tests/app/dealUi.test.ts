// @vitest-environment node
import { ask } from './conversationFixtures';
import { expect, it, vi } from 'vitest';
import { checkedOffer } from '../../src/app/answerOffer';
import { allHits, loadAllForSearch } from '../../src/app/search';
import { myDeals } from '../../src/app/state';
import { firstMember } from '../../src/domain/model';
import { derivedId } from '../../src/domain/derivedId';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('uses the same twenty owned deals for search, loading and answers across a forty-deal portfolio', async () => {
  const app = recoveryApp();
  const { store } = app;
  try {
    const base = await recoveryDeal(app);
    const state = store.get();
    const deal = state.deals[base];
    state.deals = {};
    state.members = {};
    const portfolios = ['Acquisition', 'Refinancing', 'Expansion', 'Construction'];
    const expected: string[] = [];
    for (const [index, name] of PORTFOLIO_ASSETS.slice(0, 10).flatMap((asset) =>
      portfolios.map((phase) => `Portfolio ${asset} ${phase}`)).entries()) {
      const id = derivedId('d', [name]);
      state.deals[id] = { ...deal, id, name };
      const member = firstMember(id, index % 2 ? 'Another reviewer' : state.user!.name, deal.createdAt);
      state.members[member.id] = member;
      if (index % 2 === 0) expected.push(id);
    }
    expect(Object.keys(state.deals)).toHaveLength(40);
    expect(myDeals(state).map((entry) => entry.id)).toEqual(expected);
    expect(new Set(allHits(state, 'Portfolio').filter((hit) => hit.kind === 'deal').map((hit) => hit.key)))
      .toEqual(new Set(expected));
    const load = vi.spyOn(store, 'loadDeal').mockResolvedValue(undefined);
    vi.spyOn(store, 'refreshChecklist').mockResolvedValue(undefined);
    await loadAllForSearch(store);
    expect(load.mock.calls.map(([id]) => id)).toEqual(expected);
    const answer = vi.spyOn(store.services.ai, 'answer')
      .mockResolvedValue({ ok: true, value: { text: 'No gaps.', sources: [] } });
    await ask(store, { kind: 'all' }, 'Which agreements lack lender consent?');
    expect(answer.mock.calls[0][0].dealIds).toEqual(expected);
    for (const entry of Object.values(state.deals)) {
      const offer = checkedOffer(state, { kind: 'all' }, { action: 'open page', page: 'qa', deal: entry.name });
      expect(offer?.kind === 'page' && offer.dealId).toBe(expected.includes(entry.id) ? entry.id : false);
    }
  } finally {
    store.closing();
    await app.repo.close();
  }
});
