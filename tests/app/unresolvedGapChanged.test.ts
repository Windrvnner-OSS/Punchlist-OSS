// @vitest-environment node
// #89: "Add all unresolved to Q&A" previews a question drafted for a gap; the gap's need then changes (same item,
// still a gap). Apply refuses it as changed since, so the question drafted for the old need is never logged.
import { expect, it, vi } from 'vitest';
import { ApplyUnresolved, PreviewUnresolved } from '../../src/app/actions/unresolved';
import { AddDealItems } from '../../src/app/commands/checklist';
import { dealQuestions } from '../../src/app/state';
import { itemId } from '../../src/domain/checklist';
import { ok, resultValue } from '../../src/domain/result';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('a gap whose need changed after the preview is not logged with the obsolete December request', async () => {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Insurance certificate';
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  const gap = (need: string) => async () => ok([{ id, text, need, result: 'gap' as const, docs: [] }]);
  store.services.ai.checklist = gap('A signed December insurance certificate');
  await store.refreshChecklist(dealId, true);
  const phrased = (items: { need: string }[]) => items.map((p) => `Please provide: ${p.need}`);
  store.services.ai.phrase = vi.fn(async ({ items }) => ok(phrased(items)));
  store.services.ai.askedAlready = async () => ok(null);
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.points.map((p) => p.text)).toEqual(['Please provide: A signed December insurance certificate']);
  // the same item is still a gap, now asking for something else
  store.services.ai.checklist = gap('January renewal proof of payment');
  await store.refreshChecklist(dealId, true);
  const applied = await ApplyUnresolved.run(store, { dealId, points: preview.points, links: [] });
  const logged = dealQuestions(store.get(), dealId).map((q) => q.text);
  expect(applied.ok).toBe(false);
  expect(logged, JSON.stringify(applied)).not.toContain('Please provide: A signed December insurance certificate');
});

it('control: with the gap unchanged the previewed question is logged', async () => {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Insurance certificate';
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  store.services.ai.checklist = async () => ok([
    { id, text, need: 'A signed December insurance certificate', result: 'gap' as const, docs: [] },
  ]);
  await store.refreshChecklist(dealId, true);
  const phrased = (items: { need: string }[]) => items.map((p) => `Please provide: ${p.need}`);
  store.services.ai.phrase = vi.fn(async ({ items }) => ok(phrased(items)));
  store.services.ai.askedAlready = async () => ok(null);
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  resultValue(await ApplyUnresolved.run(store, { dealId, points: preview.points, links: [] }));
  expect(dealQuestions(store.get(), dealId).map((q) => q.text))
    .toEqual(['Please provide: A signed December insurance certificate']);
});
