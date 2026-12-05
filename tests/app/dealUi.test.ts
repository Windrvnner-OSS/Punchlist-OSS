// @vitest-environment node
import { ask } from './conversationFixtures';
import { expect, it, vi } from 'vitest';
import { checkedOffer } from '../../src/app/answerOffer';
import { allHits, loadAllForSearch } from '../../src/app/search';
import { myDeals } from '../../src/app/state';
import { Item, itemId } from '../../src/domain/checklist';
import { firstMember } from '../../src/domain/model';
import { derivedId } from '../../src/domain/derivedId';
import { PORTFOLIO_ASSETS } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('settles off only on a mounted checklist after listeners see the triggering state', async () => {
  const app = recoveryApp();
  const { store } = app;
  try {
    const dealId = await recoveryDeal(app);
    const route = { name: 'checklist', dealId } as const;
    const turns: string[] = [];
    store.subscribe((state) => turns.push(state.ui.checklistFilter));
    store.ui({ route: { ...route, dealId: 'missing' }, checklistFilter: 'off' });
    await Promise.resolve();
    expect(store.get().ui.checklistFilter).toBe('off');
    store.ui({ route });
    store.ui({ route: { name: 'qa', dealId } });
    await Promise.resolve();
    expect(store.get().ui.checklistFilter).toBe('off');
    store.ui({ route });
    store.ui({ checklistFilter: 'gap', selectedChecklist: 'explicit' });
    await Promise.resolve();
    expect(store.get().ui).toMatchObject({ checklistFilter: 'gap', selectedChecklist: 'explicit' });
    const text = 'Confirm lender consent to the transfer of the project company.';
    const id = itemId(dealId, text);
    const deal = store.get().deals[dealId];
    store.get().items[id] = Item.parse({ id, dealId, text, off: true, rev: 1,
      createdAt: deal.createdAt, updatedAt: deal.updatedAt });
    store.ui({ checklistFilter: 'off' });
    await Promise.resolve();
    expect(store.get().ui.checklistFilter).toBe('off');
    store.get().items = {};
    for (const checked of [undefined, 'failed'] as const) {
      if (checked) store.get().checklists[dealId] = checked;
      else delete store.get().checklists[dealId];
      turns.length = 0;
      store.ui({ checklistFilter: 'off' });
      expect(turns).toEqual(['off']);
      await Promise.resolve();
      expect(turns).toEqual(['off', 'all']);
    }
    turns.length = 0;
    for (const filter of ['off', 'off', 'off'] as const) store.ui({ checklistFilter: filter });
    await Promise.resolve();
    expect(turns).toEqual(['off', 'off', 'off', 'all']);
  } finally {
    store.closing();
    await app.repo.close();
  }
});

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
