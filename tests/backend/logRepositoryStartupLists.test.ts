// @vitest-environment node
import { expect, it } from 'vitest';
import { carry, Mem, pc, val } from './logRepositoryKit';

/** A shared folder that counts how often its names are listed */
class Counting extends Mem {
  lists = 0;

  override list() {
    this.lists++;
    return super.list();
  }
}

/** #2275: reading every deal in the background lists the shared folder once, not once for each deal */
it('lists the shared folder a fixed number of times however many deals it holds', async () => {
  const office = pc('Office', 'adoe');
  const deals = Array.from({ length: 100 }, (_, index) => `d${String(index).padStart(3, '0')}`);
  for (const dealId of deals) {
    const question = `q-${dealId}`;
    val(await office.repo.transaction({
      writes: [{ kind: 'deal', id: dealId, data: { id: dealId, name: dealId }, expectedRev: null }],
      index: { dealId: '_', add: [{ kind: 'deal', id: dealId }] },
    }));
    val(await office.repo.transaction({
      writes: [{ kind: 'question', id: question, data: { id: question, dealId, text: dealId }, expectedRev: null }],
      index: { dealId, add: [{ kind: 'question', id: question }] },
    }));
  }
  const shared = new Counting();
  carry(office.shared, shared);
  const { repo } = pc('Laptop', 'adoe', shared);
  await repo.ready();
  expect(val(await repo.list('deal', '_'))).toHaveLength(100);
  expect(shared.lists).toBeLessThan(10);
});
