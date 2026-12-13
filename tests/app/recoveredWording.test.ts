// @vitest-environment node
// #2255: a recovered deal copy remaps old ids in its references, never in wording that equals the old deal id.
import { expect, it } from 'vitest';
import { DeleteDeal } from '../../src/app/commands/deals';
import { EditQuestionField } from '../../src/app/commands/questions';
import { recoveredDeal } from '../../src/domain/recovered';
import { okd, syncAll, twoPcs } from './pcs';

it('a question worded as the old deal id keeps that wording in the recovered copy', async () => {
  const { A, B, dealId, qid } = await twoPcs();
  // B (which A has not seen) words a question exactly as the old deal's id.
  okd(await B.store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value: dealId }));
  okd(await A.store.dispatch(DeleteDeal, { dealId, typedName: A.store.get().deals[dealId].name }));
  await syncAll(A, B);
  const copy = () => Object.values(B.store.get().deals).find((d) => d.name.endsWith('(recovered)'));
  await expect.poll(copy).toBeDefined();
  const copyId = copy()!.id;
  await B.store.loadDeal(copyId, { gaps: false });
  const copied = Object.values(B.store.get().questions).filter((q) => q.dealId === copyId);
  expect(copied.length).toBeGreaterThan(0);
  const edited = copied.find((q) => q.text === dealId || q.text === copyId);
  expect(edited, 'the edited question was copied').toBeDefined();
  expect(edited!.dealId).toBe(copyId);
  expect(edited!.text).toBe(dealId);
});

it('remapping references leaves wording that equals an id as it is', () => {
  const dealId = 'd_OLD00000000000000000000001';
  const copyId = 'd_NEW00000000000000000000001';
  const out = recoveredDeal({
    dealId, copyId, deal: { id: dealId, name: 'Deal', folders: [] }, name: 'Deal (recovered)',
    person: 'adoe', at: '2026-01-01T00:00:00Z',
    had: [{ kind: 'question', id: 'q_1', versions: [{ id: 'q_1', dealId, n: 1, text: dealId, response: dealId }] }],
  });
  const q = out.records[0].data as { dealId: string; text: string; response: string };
  expect(q.dealId).toBe(copyId);
  expect([q.text, q.response]).toEqual([dealId, dealId]);
});
