// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectOk } from '../expectOk';
import { CreateDeal, EditDeal } from '../../src/app/commands/deals';
import { pc, TimedMem } from './pcs';

// every name shares its first 100 characters with all the others, so a cut name would collide with its neighbors
const prefix = 'Northwind Infrastructure Holdings International and Affiliated Companies of the Group '.repeat(2);
const counterpartyOf = (i: number) => `${prefix}${i} ${'x'.repeat(1 + (i % 400))}`;

async function fixture() {
  const { store } = pc('Counterparty length', 'reviewer', 0, TimedMem);
  await store.boot();
  return store;
}

describe('a deal’s counterparty is kept exactly as given, whatever its length (#1436)', () => {
  describe('2,000 deals with long counterparties sharing their first 100 characters',
    { concurrent: false, shuffle: false }, () => {
    const { shared, store } = pc('Counterparty length', 'reviewer', 0, TimedMem);
    const read = shared.read.bind(shared);
    let journalReads = 0;
    shared.read = (name) => {
      if (name.startsWith('changes-')) journalReads++;
      return read(name);
    };
    beforeAll(() => store.boot());
    afterAll(() => store.dispose());

    // Count and retain all real CreateDeal calls on the same Store, with a named checkpoint at each batch.
    for (let start = 0; start < 2_000; start += 500) {
      it(`creates deals ${start + 1} through ${start + 500}`, async () => {
        for (let index = start; index < start + 500; index++) {
          const input = { name: `Deal ${index}`, folders: [], counterparty: counterpartyOf(index) };
          const made = await store.dispatch(CreateDeal, input);
          expectOk(made, `deal ${index}`);
        }
      }, 20_000);
    }

    it('keeps every counterparty whole without repeatedly reading the common journal', () => {
      expect(journalReads).toBeLessThan(20);
      const kept = Object.values(store.get().deals).map((deal) => deal.counterparty).sort();
      expect(kept).toEqual(Array.from({ length: 2_000 }, (_, index) => counterpartyOf(index)).sort());
    });
  });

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
