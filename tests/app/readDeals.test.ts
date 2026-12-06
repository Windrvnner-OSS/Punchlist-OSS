// ListDeals and GetDeal: the deals a person has, read by id or name (#1616).
import { describe, expect, it } from 'vitest';
import { GetDeal, ListDeals } from '../../src/app/actions/readDeals';
import { CATALOG } from '../fixtures/catalogEntries';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { firstMember } from '../../src/domain/model';
import { make, refusal } from './dealKit';

async function booted() {
  const made = make();
  await made.store.boot();
  return made;
}

describe('the deal read actions', () => {
  it('are in the catalog', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListDeals');
    expect(names).toContain('GetDeal');
  });

  it('refuse an empty deal and page 0 in their schemas', () => {
    expect(GetDeal.input.safeParse({ deal: '' }).success).toBe(false);
    expect(ListDeals.input.safeParse({ page: 0 }).success).toBe(false);
  });
});

describe('GetDeal', () => {
  it('reads the same deal by its id and by its name', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const deal = Object.values(made.store.get().deals)[0];
    const byId = await GetDeal.run(made.store, GetDeal.input.parse({ deal: deal.id }));
    const byName = await GetDeal.run(made.store, GetDeal.input.parse({ deal: deal.name }));
    expect(byId.ok && byId.value.id).toBe(deal.id);
    expect(byName.ok && byName.value.id).toBe(deal.id);
  });

  it('does not match a padded or differently cased name', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const name = Object.values(made.store.get().deals)[0].name;
    for (const wrong of [` ${name}`, `${name} `, name.toUpperCase(), name.toLowerCase()]) {
      expect(refusal(await GetDeal.run(made.store, GetDeal.input.parse({ deal: wrong })))?.kind).toBe('notFound');
    }
  });

  it('takes two deals whose names differ only by case as two names', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    await made.store.dispatch(CreateDeal, { name: 'proseware', folders: [] });
    const deals = Object.values(made.store.get().deals);
    for (const deal of deals) {
      const found = await GetDeal.run(made.store, GetDeal.input.parse({ deal: deal.name }));
      expect(found.ok && found.value.id).toBe(deal.id);
    }
  });

  it('refuses two deals of one name and lists both', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const ids = Object.keys(made.store.get().deals);
    const name = made.store.get().deals[ids[0]].name;
    expect(made.store.get().deals[ids[1]].name).toBe(name);
    const error = refusal(await GetDeal.run(made.store, GetDeal.input.parse({ deal: name })));
    expect(error?.kind).toBe('rejected');
    for (const id of ids) expect(error?.message).toContain(id);
  });
});

describe('a deal the person turned off', () => {
  it('is not listed and not found by name, but is found by id', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const deal = Object.values(made.store.get().deals)[0];
    await made.store.dispatch(SetDealMember, { dealId: deal.id, on: false });
    const listed = await ListDeals.run(made.store, ListDeals.input.parse({}));
    expect(listed.ok && listed.value.items).toEqual([]);
    expect(refusal(await GetDeal.run(made.store, GetDeal.input.parse({ deal: deal.name })))?.kind).toBe('notFound');
    const byId = await GetDeal.run(made.store, GetDeal.input.parse({ deal: deal.id }));
    expect(byId.ok && byId.value.id).toBe(deal.id);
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
      const result = await ListDeals.run(made.store, ListDeals.input.parse({ page }));
      sizes.push(result.ok ? result.value.items.length : -1);
    }
    expect(sizes).toEqual([25, 25, 10]);
  });

  it('lists deals by name, then id', async () => {
    const made = await booted();
    for (const name of ['Zeta', 'alpha', 'Mid']) await made.store.dispatch(CreateDeal, { name, folders: [] });
    const result = await ListDeals.run(made.store, ListDeals.input.parse({}));
    const names = result.ok ? result.value.items.map((deal) => deal.name.toLowerCase()) : [];
    expect(names).toEqual([...names].sort());
  });

  it('orders numbers in names as numbers, as the app lists deals', async () => {
    const made = await booted();
    for (const name of ['Deal 10', 'Deal 9']) await made.store.dispatch(CreateDeal, { name, folders: [] });
    const result = await ListDeals.run(made.store, ListDeals.input.parse({}));
    const names = result.ok ? result.value.items.map((deal) => deal.name) : [];
    expect(names.map((name) => name.replace(/\D/g, ''))).toEqual(['9', '10']);
  });

  it('puts two deals with one name key in id order', async () => {
    const made = await booted();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const first = Object.values(made.store.get().deals)[0];
    // an id that sorts before the first deal's, so the order is not the order the deals were made in
    const earlier = { ...first, id: 'd_00000000000000000000000000', name: first.name };
    const member = firstMember(earlier.id, made.store.get().user!.name, earlier.createdAt);
    const writes = [
      { kind: 'deal' as const, id: earlier.id, data: earlier, expectedRev: null },
      { kind: 'member' as const, id: member.id, data: member, expectedRev: null },
    ];
    const add = [
      { kind: 'deal' as const, id: earlier.id },
      { kind: 'member' as const, id: member.id },
    ];
    const index = { dealId: '_', add };
    const written = await made.repo.transaction({ writes, index });
    expect(written.ok).toBe(true);
    const again = make({ repo: made.repo });
    await again.store.boot();
    const result = await ListDeals.run(again.store, ListDeals.input.parse({}));
    const ids = result.ok ? result.value.items.map((deal) => deal.id) : [];
    expect(ids).toEqual([earlier.id, first.id]);
  });
});
