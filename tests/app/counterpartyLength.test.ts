// @vitest-environment node
import { expectOk } from '../expectOk';
import { describe, expect, it } from 'vitest';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { pc } from './pcs';

// every name shares its first 100 characters with all the others, so a cut name would collide with its neighbors
const prefix = 'Northwind Infrastructure Holdings International and Affiliated Companies of the Group '.repeat(2);
const counterpartyOf = (i: number) => `${prefix}${i} ${'x'.repeat(1 + (i % 400))}`;

async function fixture() {
  const { store } = pc('Counterparty length', 'reviewer');
  await store.boot();
  return store;
}

describe('a deal’s counterparty is kept exactly as given, whatever its length (#1436)', () => {
  it('2,000 deals with long counterparties that share their first 100 characters are all created whole', async () => {
    const store = await fixture();
    for (let i = 0; i < 2000; i++) {
      const input = { name: `Deal ${i}`, folders: [], counterparty: counterpartyOf(i) };
      const made = await store.dispatch(CreateDeal, input);
      expectOk(made, `deal ${i}`);
    }
    const kept = Object.values(store.get().deals).map((deal) => deal.counterparty).sort();
    expect(kept).toEqual(Array.from({ length: 2000 }, (_, i) => counterpartyOf(i)).sort());
  }, 180_000);

  it('a deal’s counterparty can be edited to a name of any length, including 600 characters', async () => {
    const store = await fixture();
    const made = await store.dispatch(CreateDeal, { name: 'Edited', folders: [], counterparty: 'Short' });
    expectOk(made);
    const dealId = Object.values(store.get().deals).find((deal) => deal.counterparty === 'Short')!.id;
    const long = `Counterparty ${'a name of any length '.repeat(30)}`.trim();
    expect(long.length).toBeGreaterThan(600);
    const edited = await store.dispatch(EditDeal, { dealId, counterparty: long });
    expectOk(edited);
    expect(store.get().deals[dealId].counterparty).toBe(long);
  });
});
