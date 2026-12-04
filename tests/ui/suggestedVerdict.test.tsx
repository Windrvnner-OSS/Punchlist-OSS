// @vitest-environment jsdom
import { render } from 'preact';
import { expect, it, onTestFinished, vi } from 'vitest';
import './keptTextSession';
import { CreateQuestion } from '../../src/app/commands/questions';
import { askVerdict, convKey } from '../../src/app/conversations';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok } from '../../src/domain/result';
import { ConversationPage } from '../../src/ui/conversation';
import { StoreContext } from '../../src/ui/hooks';
import { deal, make } from '../app/importKit';
import { val } from '../backend/reviewKit';

it('shows the stored verdict and Check Again after reopening the conversation', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const scope = { kind: 'deal', dealId } as const;
  const conversation = convKey(scope);
  const text = 'Which version of the agreement was signed?';
  val(await store.dispatch(CreateQuestion, { dealId, text }));
  const question = Object.values(store.get().questions)[0].id;
  const prompt: Message = {
    id: 'prompt', role: 'me', state: 'done', text: 'What was signed?', at: '2026-11-01T00:00:00Z',
  };
  const answer: Message = {
    id: 'answer', role: 'ai', state: 'done', text: 'The June version.', at: '2026-11-01T00:00:01Z',
  };
  store.setThread(conversation, [prompt, answer]);
  val(await store.keepSuggested(conversation, { answer: answer.id, question, text, proposed: true, order: 0 }));
  const addresses = vi.spyOn(store.services.ai, 'addresses')
    .mockResolvedValue(ok({ verdict: 'yes', why: 'It names the signed version.' }));
  await askVerdict(store, windowCatalog(store), conversation, question, answer.id);

  const reopened = new Store(store.services);
  await reopened.boot();
  await reopened.loadDeal(dealId, { gaps: false });
  val(await reopened.conversationsRestored());
  const host = document.createElement('div');
  onTestFinished(() => render(null, host));
  render(
    <StoreContext.Provider value={reopened}>
      <ConversationPage scope={scope} />
    </StoreContext.Provider>, host,
  );
  expect(host.querySelector('.suggest .verdict')?.textContent).toContain('Answers it. It names the signed version.');
  expect(host.querySelector('.suggest .ask')?.textContent).toBe('Check Again');
  expect(addresses).toHaveBeenCalledExactlyOnceWith({ dealId, question: text, answer: answer.text });
});
