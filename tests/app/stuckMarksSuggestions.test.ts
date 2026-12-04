// @vitest-environment node
import { expect, it, onTestFinished, vi } from 'vitest';
import { askVerdict, convKey } from '../../src/app/conversations';
import { windowCatalog } from '../../src/app/windowCatalog';
import { largeDeal, make } from './dealKit';

it('clears the in-progress answer check after a rejected call and saves the verdict on retry', async () => {
  const made = make();
  const { store } = made;
  onTestFinished(() => store.dispose());
  const dealId = await largeDeal(made);
  const question = Object.values(store.get().questions).find((entry) => entry.dealId === dealId)!;
  const reply = { id: 'm1', role: 'ai' as const, text: 'Section 4 covers it.', state: 'done' as const, at: '' };
  const conversation = convKey({ kind: 'deal', dealId });
  store.setThread(conversation, [reply]);
  const key = `${reply.id}|${question.id}`;
  const catalog = windowCatalog(store);
  vi.spyOn(store.services.ai, 'addresses').mockRejectedValueOnce(new Error('addresses rejected'));

  await askVerdict(store, catalog, conversation, question.id, reply.id);
  expect(store.get().ui.verdicts[key]).toBe('failed');
  await askVerdict(store, catalog, conversation, question.id, reply.id);
  expect(store.get().ui.verdicts[key]).toBeUndefined();
  expect(store.get().suggested[conversation]).toEqual([expect.objectContaining({
    question: question.id, verdict: { verdict: expect.any(String), why: expect.any(String) },
  })]);
});
