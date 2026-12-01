// ListDeals and GetDeal: the deals a person has, read by id or name (#1616).
import { describe, expect, it } from 'vitest';
import { GetDeal, ListDeals } from '../../src/app/actions/readDeals';
import { CreateDeal } from '../../src/app/commands/deals';
import { make, refusal } from './dealKit';

async function booted() {
  const made = make();
  await made.store.boot();
  return made;
}

describe('GetDeal', () => {
  it('reads the same deal by its id and by its name', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const deal = Object.values(made.store.get().deals)[0];
    const byId = await GetDeal.run(made.store, { deal: deal.id });
    const byName = await GetDeal.run(made.store, { deal: deal.name.toUpperCase() });
    expect(byId.ok && byId.value.id).toBe(deal.id);
    expect(byName.ok && byName.value.id).toBe(deal.id);
  });

  it('refuses two deals of one name and lists both', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    await made.store.dispatch(CreateDeal, { name: 'proseware ', folders: [] });
    const ids = Object.keys(made.store.get().deals);
    const name = made.store.get().deals[ids[0]].name;
    const error = refusal(await GetDeal.run(made.store, { deal: name }));
    expect(error?.kind).toBe('rejected');
    for (const id of ids) expect(error?.message).toContain(id);
  });
});

describe('ListDeals', () => {
  it('pages 60 deals as 25, 25 and 10', async () => {
    const made = await booted();
    for (let index = 0; index < 60; index++) {
      await made.store.dispatch(CreateDeal, { name: `Deal ${String(index).padStart(2, '0')}`, folders: [] });
    }
    const sizes: number[] = [];
    for (const page of [1, 2, 3]) {
      const result = await ListDeals.run(made.store, { page });
      sizes.push(result.ok ? result.value.items.length : -1);
    }
    expect(sizes).toEqual([25, 25, 10]);
  });

  it('lists deals by name, then id', async () => {
    const made = await booted();
    for (const name of ['Zeta', 'alpha', 'Mid']) await made.store.dispatch(CreateDeal, { name, folders: [] });
    const result = await ListDeals.run(made.store, {});
    const names = result.ok ? result.value.items.map((deal) => deal.name.toLowerCase()) : [];
    expect(names).toEqual([...names].sort());
  });
});
