// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { requiredChecklistRead } from '../../src/backend/checklistReadPolicy';
import { makeSettleOwn } from '../../src/backend/checklistSettlement';
import { items } from './arrivalEvidenceKit';
import { citedItems, nineSources, seedBaseline } from './ownReadsKit';
import { deal, itemsIn, Mem, recordsIn, setup, val } from './reviewKit';

it('holds unavailable owners out of wide and packed reads', async () => {
  const [heldWide, heldPacked, wide, packed] = items;
  const packedSources = nineSources.slice(0, 1);
  const own = new Map([
    [heldWide.id, nineSources], [heldPacked.id, packedSources],
    [wide.id, nineSources], [packed.id, packedSources],
  ]);
  const hold = vi.fn(async () => {});
  const readWide = vi.fn(async () => new Map());
  const settle = vi.fn(async () => []);
  const settleOwn = makeSettleOwn({
    heldOwn: new Map([[heldWide.id, 'Wide source unavailable'], [heldPacked.id, 'Packed source unavailable']]),
    hold,
    width: 2,
    readWide,
    settleReply: async () => false,
    settle,
  });

  await settleOwn([heldWide, heldPacked, wide, packed], own, false, requiredChecklistRead);

  expect(hold.mock.calls).toEqual([[heldWide, 'Wide source unavailable'], [heldPacked, 'Packed source unavailable']]);
  expect.soft(readWide).toHaveBeenCalledExactlyOnceWith([wide], own, requiredChecklistRead, true);
  expect.soft(settle).toHaveBeenCalledExactlyOnceWith(
    [packed], packedSources, false, own, requiredChecklistRead, undefined, undefined,
  );
});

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

it('searches unassigned rows in order before rows returned by Standard', async () => {
  const [back, firstEmpty, secondEmpty] = items;
  const shared = new Mem();
  const records = nineSources.slice(0, 1);
  seedBaseline(shared, [back], () => records);
  const check = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more', need: 'The executed schedule' })),
  }), { d1: records }, {
    shared, installId: 'pc', checklist: () => ({ broad: [back, firstEmpty, secondEmpty], product: [], sector: [] }),
    agent: ({ prompt }) => ({ items: recordsIn(prompt).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    const searched = check.agentCalls.filter(({ prompt }) => prompt.includes('This is turn 1 of'))
      .flatMap(({ prompt }) => recordsIn(prompt).map(({ tag }) => tag));
    expect(searched).toEqual([firstEmpty.id, secondEmpty.id, back.id]);
  } finally {
    await check.ai.close();
  }
});
