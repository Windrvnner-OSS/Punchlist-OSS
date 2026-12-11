// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as settlement from '../../src/backend/checklistSettlement';
import { UNUSABLE_ON_IT } from '../../src/backend/limits';
import { deferred } from '../fixtures/deferred';
import { checkLines, deal, doc, itemsIn, Mem, recordsIn, seedCheckBaseline, sentNames, setup, val } from './reviewKit';
const agreement = doc(1, 'Agreement.pdf');
vi.mock(import('../../src/backend/checklistEvidence'), async (load) => {
  const evidence = await load();
  return {
    ...evidence,
    // Supply a candidate look alongside the recorded required selection without a Fast model pass.
    chooseChecklistEvidence: ((deps, item, look, recorded, own, optional) =>
      evidence.chooseChecklistEvidence(deps, item, item.id === 'candidate' ? { docs: [agreement.docId] } : look,
        recorded, own, optional)) satisfies typeof evidence.chooseChecklistEvidence,
  };
});
it('settles a weak former companion only after its own selected evidence was attempted', async () => {
  const required = { id: 'required', text: 'Confirm the agreement' };
  const candidate = { id: 'candidate', text: 'Confirm the renewal' };
  const shared = new Mem();
  seedCheckBaseline(shared, [required], () => [agreement]);
  const check = setup((call) => ({
    items: itemsIn(call).some(({ tag }) => tag === required.id) ? [{
      id: required.id, result: 'ok', where: [{ doc: agreement.docId, page: 1, quote: agreement.name }],
    }] : [],
  }), { d1: [agreement] }, {
    shared, width: 2, installId: 'pc', checklist: () => ({ broad: [required, candidate], product: [], sector: [] }),
  });
  // Inspect the first work pass even if an omitted row prevents the round from finishing.
  const finished = deferred<void>();
  const makeWork = settlement.makeChecklistWork;
  const spy = vi.spyOn(settlement, 'makeChecklistWork').mockImplementation((deps) => {
    const work = makeWork(deps);
    return (...args) => work(...args).then(() => finished.resolve());
  });
  try {
    await deal(check.repo);
    await Promise.race([finished.promise, check.ai.checkAll({ dealId: 'd1', deep: true }).then(val)]);
    const attempts = check.calls.filter(({ model }) => model === 'standard').map((call) => ({
      owners: [...new Set(recordsIn(call.prompt).map(({ tag }) => tag))], files: sentNames(call),
    }));
    const written = checkLines(shared).filter(({ item, run }) => item && run);
    expect(attempts).toContainEqual({ owners: [candidate.id], files: [agreement.name] });
    expect(written.find(({ item }) => item === required.id)).toMatchObject({
      result: 'ok', where: [expect.objectContaining({ docId: agreement.docId })],
    });
    expect(written.filter(({ item }) => item === candidate.id)).toMatchObject([
      { result: 'unsettled', why: UNUSABLE_ON_IT },
    ]);
    expect(written.find(({ item }) => item === candidate.id)?.where).toBeUndefined();
    expect(check.agentCalls).toEqual([]);
  } finally {
    spy.mockRestore();
    await check.ai.close();
  }
});
