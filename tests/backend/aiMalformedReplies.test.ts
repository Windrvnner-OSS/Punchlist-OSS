// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { scaleMemoInput } from '../fixtures/memoScale';
import { ask, deal, doc, FA, flagIds, setup, val } from './aiKit';
import { itemsIn } from './reviewKit';

vi.setConfig({ testTimeout: processTimeout });

it('retries a kept chat reply whose selected block has a non-text member after 500 entries', async () => {
  const texts = Array.from({ length: 500 }, (_, index) =>
    scaleMemoInput.findings[index % scaleMemoInput.findings.length].title);
  const bad = JSON.stringify({ text: [...texts, { evidence: 'Unreviewed covenant' }], sources: [] });
  const script = () => ({ text: 'The corrected answer.', sources: [] });
  const fixture = setup(script, { d1: [] }, {
    talks: true, turn: (_call, attempt) => attempt === 1 ? `{"aside":true}\n${bad}` : script(),
  });
  const result = await fixture.ai.answer(ask('What did the review find?'));
  expect(result).toMatchObject({ ok: true });
  expect(fixture.turns).toHaveLength(2);
});


it('A non-string need is retried before it can become a gap', async () => {
  const text = 'The signed lease is in the data room';
  const checklist = { broad: [{ id: 'b1', text }], product: [], sector: [] };
  const documents = Array.from({ length: 500 }, (_, index) => doc(index + 500, `Lease record ${index}.pdf`));
  const fixture = setup((call) => ({ items: itemsIn(call).map(({ tag }) => ({
    id: tag, result: 'more', need: ['Signed lease', { text: 'Lease copy' }],
  })) }), { d1: [FA, ...documents] }, { checklist: () => checklist, flags: flagIds(['b1']) });
  await deal(fixture.repo);
  const result = val(await fixture.ai.firstPass('d1'));
  expect.soft(result.gaps).toEqual([]);
  expect.soft(result.unsettled).toContain('b1');
  expect(fixture.calls.length).toBeGreaterThan(1);
});
