// @vitest-environment node
import { expect, it } from 'vitest';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { quotedPlace } from './ownReadsKit';
import { deal, doc, itemsIn, Mem, seedCheckBaseline, sentNames, setup, val } from './reviewKit';

it('pools peer and baseline selections without a baseline mandate', async () => {
  const shared = new Mem();
  const absent = doc(3, 'Schedule.pdf');
  const records = [agreement, license];
  seedCheckBaseline(shared, [terms], () => [agreement]);
  seedNamedWork(shared, records.map(({ docId }) => docId), false, [],
    [agreement.docId], [license.docId, absent.docId]);
  const check = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => ({
      id: tag,
      result: 'ok',
      where: [quotedPlace(tag === terms.id ? agreement.docId : license.docId)],
    })),
  }), { d1: records }, {
    shared, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const asks = check.calls.filter((call) => call.model === 'standard' && itemsIn(call).length);
    expect(asks.map((call) => ({ rows: itemsIn(call).map(({ tag }) => tag), docs: sentNames(call) })))
      .toEqual([{ rows: [terms.id, permit.id], docs: [agreement.name, license.name] }]);
  } finally {
    await check.ai.close();
  }
});
