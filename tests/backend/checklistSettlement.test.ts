// @vitest-environment node
import { expect, it } from 'vitest';
import { items } from './arrivalEvidenceKit';
import { citedItems, nineSources, seedBaseline } from './ownReadsKit';
import { deal, itemsIn, Mem, setup, val } from './reviewKit';

it('settles wide owners before packed owners even when the packed row comes first', async () => {
  const [packed, wide] = items;
  const shared = new Mem();
  seedBaseline(shared, [packed, wide], (item) => item === wide ? nineSources : nineSources.slice(0, 1));
  const check = setup(citedItems, { d1: nineSources }, {
    shared, installId: 'pc', checklist: () => ({ broad: [packed, wide], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    const standardItems = check.calls.filter(({ model }) => model === 'standard')
      .flatMap((call) => itemsIn(call).map(({ tag }) => tag));
    expect(standardItems).toEqual([wide.id, wide.id, packed.id]);
  } finally {
    await check.ai.close();
  }
});
