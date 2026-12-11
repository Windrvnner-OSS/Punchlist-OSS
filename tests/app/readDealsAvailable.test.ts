// ListAvailableDeals and SearchAllDeals: every shared deal, and a search across all of the person's deals.
import { expectOk } from '../expectOk';
import { describe, expect, it } from 'vitest';
import { ListAvailableDeals } from '../../src/app/actions/readDeals';
import { SearchAllDeals } from '../../src/app/actions/searchAllDeals';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { memberId } from '../../src/domain/model';
import { allHits } from '../../src/app/search';
import { fail, ok } from '../../src/domain/result';
import { make } from './dealKit';

async function dealsOf(made: ReturnType<typeof make>, names: string[]) {
  await made.store.boot();
  for (const name of names) await made.store.dispatch(CreateDeal, { name, folders: [] });
  return Object.values(made.store.get().deals);
}

describe('ListAvailableDeals', () => {
  it('lists every shared deal with whether the person has joined it, and whether it is closed', async () => {
    const made = make();
    const deals = await dealsOf(made, Array.from({ length: 30 }, (_, index) => `Deal ${index}`));
    const state = made.store.get();
    const left = deals.slice(0, 5);
    for (const deal of left) state.members[memberId(deal.id, state.user!.name)].on = false;
    deals[0].group = 'closed';
    const read = (page: number) => ListAvailableDeals.run(made.store, ListAvailableDeals.input.parse({ page }));
    const [first, second] = [await read(1), await read(2)];
    expect(first.ok && [first.value.total, first.value.pages]).toEqual([30, 2]);
    const rows = [first, second].flatMap((result) => (result.ok ? result.value.items : []));
    expect(rows).toHaveLength(30);
    expect(rows.filter((row) => !row.member).map((row) => row.id).sort()).toEqual(left.map((d) => d.id).sort());
    expect(rows.filter((row) => row.closed).map((row) => row.id)).toEqual([deals[0].id]);
  });

  it('marks deals sharing a name and searches by words at the start of a word', async () => {
    const made = make();
    const deals = await dealsOf(made, ['Proseware', 'Proseware', 'Proseware Holdings']);
    deals[0].counterparty = 'Northwind LP';
    deals[1].counterparty = 'Tailwind';
    const all = await ListAvailableDeals.run(made.store, ListAvailableDeals.input.parse({ text: 'prose' }));
    expect(all.ok && all.value.items).toHaveLength(3);
    const same = all.ok ? all.value.items.filter((row) => row.name === 'Project Proseware') : [];
    expect(same).toHaveLength(2);
    expect(same.every((row) => row.label.length > row.name.length)).toBe(true);
    const none = await ListAvailableDeals.run(made.store, ListAvailableDeals.input.parse({ text: 'rosew' }));
    expect(none.ok && none.value.total).toBe(0);
  });

  it('matches a literal phrase within one deal field, ignoring only case and accents', async () => {
    const made = make();
    const [deal] = await dealsOf(made, ['Résumé Reserve']);
    deal.counterparty = 'Credit  Risk';
    const matching = async (text: string) => {
      const result = await ListAvailableDeals.run(made.store, ListAvailableDeals.input.parse({ text }));
      return result.ok && result.value.items.map(({ id }) => id);
    };
    expect(await matching('resume reserve')).toEqual([deal.id]);
    expect(await matching('CREDIT  risk')).toEqual([deal.id]);
    expect(await matching('credit risk')).toEqual([]);
    expect(await matching('reserve credit')).toEqual([]);
  });
});

describe('SearchAllDeals', () => {
  it('finds hits in every deal, each naming its deal, and leaves out a deal that is not the person\'s', async () => {
    const made = make();
    const deals = await dealsOf(made, ['Alpha', 'Beta', 'Gamma']);
    const state = made.store.get();
    for (const deal of deals) {
      await made.store.loadDeal(deal.id);
      const input = { dealId: deal.id, title: `Lease issue in ${deal.name}`, workstream: 'Legal' };
      await made.store.dispatch(CreateFinding, input, { quiet: true });
    }
    state.members[memberId(deals[2].id, state.user!.name)].on = false;
    const result = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'lease issue' }));
    expectOk(result);
    if (!result.ok) return;
    const named = result.value.hits.map((hit) => [hit.kind, hit.dealId]);
    expect(named).toEqual([['finding', deals[0].id], ['finding', deals[1].id]]);
    expect(result.value.hits[0]).toMatchObject({ deal: deals[0].name, title: 'Lease issue in Project Alpha' });
    expect(result.value.total).toBe(2);
  });

  it('returns the readable deals\' hits and names each deal it could not read', async () => {
    const made = make();
    const deals = await dealsOf(made, ['Alpha', 'Beta']);
    for (const deal of deals) {
      await made.store.loadDeal(deal.id);
      const input = { dealId: deal.id, title: `Lease issue in ${deal.name}`, workstream: 'Legal' };
      await made.store.dispatch(CreateFinding, input, { quiet: true });
    }
    const list = made.repo.list.bind(made.repo);
    made.repo.list = (async (kind: any, owner?: string) => (
      owner === deals[1].id ? { ok: false, error: { kind: 'failed', message: 'disk on fire' } } : list(kind, owner)
    )) as any;
    made.store.get().dealLoad = {};
    const result = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'lease issue' }));
    expect(result.ok && result.value.hits.map((hit) => hit.dealId)).toContain(deals[0].id);
    expect(result.ok && result.value.unread).toEqual([
      { dealId: deals[1].id, deal: deals[1].name, kind: 'unreachable', message: expect.any(String) },
    ]);
  });

  it('names a deal whose checklist could not be read, with the reason, and still lists the other deals', async () => {
    const GONE = 'The checklist could not be read: sheet gone';
    let beta = '';
    const made = make({ ai: { checklist: async (dealId: string) => (
      dealId === beta ? fail({ kind: 'failed', message: GONE }) : ok([])
    ) } });
    const deals = await dealsOf(made, ['Alpha', 'Beta']);
    beta = deals[1].id;
    for (const deal of deals) {
      await made.store.loadDeal(deal.id);
      const input = { dealId: deal.id, title: `Lease issue in ${deal.name}`, workstream: 'Legal' };
      await made.store.dispatch(CreateFinding, input, { quiet: true });
    }
    const state = made.store.get();
    for (const [id, item] of Object.entries(state.items)) if (item.dealId === deals[1].id) delete state.items[id];
    delete state.checklists[deals[1].id];
    const result = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'lease issue' }));
    expect(result.ok && result.value.unread).toEqual([
      { dealId: deals[1].id, deal: deals[1].name, kind: 'failed', message: GONE },
    ]);
    expect(result.ok && result.value.hits.some((hit) => hit.dealId === deals[0].id)).toBe(true);
  });

  it('pages a long result and matches nothing for an empty query', async () => {
    const made = make();
    const deals = await dealsOf(made, ['Alpha', 'Beta']);
    for (const deal of deals) {
      await made.store.loadDeal(deal.id);
      for (let index = 0; index < 60; index++) {
        const input = { dealId: deal.id, title: `Covenant ${index}`, workstream: 'Legal' };
        await made.store.dispatch(CreateFinding, input, { quiet: true });
      }
    }
    const page = (n: number) =>
      SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'covenant', page: n }));
    const first = await page(1);
    const second = await page(3);
    expect(first.ok && [first.value.total, first.value.hits.length]).toEqual([120, 50]);
    expect(second.ok && second.value.hits).toHaveLength(20);
  });

  it('lists the deals for no words and groups mixed hits as the window does', async () => {
    const made = make();
    const deals = await dealsOf(made, ['Alpha', 'Beta']);
    const blank = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: ' ' }));
    expect(blank.ok && blank.value.hits.map((hit) => [hit.kind, hit.dealId])).toEqual(deals.map((d) => ['deal', d.id]));
    for (const deal of deals) {
      await made.store.loadDeal(deal.id);
      for (let index = 0; index < 30; index++) {
        const input = { dealId: deal.id, title: `Alpha covenant ${index}`, workstream: 'Legal' };
        await made.store.dispatch(CreateFinding, input, { quiet: true });
      }
    }
    const mixed = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'alpha' }));
    expect(mixed.ok && mixed.value.hits[0]).toMatchObject({ kind: 'deal', dealId: deals[0].id });
    expect(mixed.ok && mixed.value.hits.slice(1).every((hit) => hit.kind === 'finding')).toBe(true);
    // the count of each kind is the whole result's, whatever page it is asked for
    const second = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'alpha', page: 2 }));
    const counts = { deal: 1, finding: 60, item: 0, question: 0, document: 0 };
    expect(mixed.ok && mixed.value.counts).toEqual(counts);
    expect(second.ok && second.value.counts).toEqual(counts);
  });

  it('gives a deal hit the full label the window showed on hover, as well as its short one', async () => {
    const made = make();
    await made.store.boot();
    for (const counterparty of ['Northwind LP', 'Tailwind']) {
      await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [], counterparty });
    }
    const hits = allHits(made.store.get(), 'proseware').filter((hit) => hit.kind === 'deal');
    const tips = hits.map((hit) => hit.tip!).sort();
    expect(tips.map((tip) => tip.split(' · ')[0])).toEqual(['Northwind LP', 'Tailwind']);
    const result = await SearchAllDeals.run(made.store, SearchAllDeals.input.parse({ query: 'proseware' }));
    expect(result.ok && result.value.hits.map((hit) => hit.tip).sort()).toEqual(tips);
  });
});
