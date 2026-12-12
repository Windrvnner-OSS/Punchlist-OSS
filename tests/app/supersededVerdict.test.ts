import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// A verdict that failed to save and is later replaced by a saved one must not come back on reload (#1739).
import { expect, it, onTestFinished, vi } from 'vitest';
import { fail } from '../../src/domain/result';
import { convKey } from '../../src/app/conversations';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { largeDeal, make } from './dealKit';
import { runNoticeAction } from './runNoticeAction';

vi.setConfig(processDeadlines('testTimeout'));

it('drops a pending verdict once a newer verdict for the same answer and question is saved', async () => {
  const made = make();
  const home = localConversations(made.store.services.local);
  const store = new Store({ ...made.store.services, conversations: home });
  onTestFinished(() => store.dispose());
  const dealId = await largeDeal({ ...made, store });
  const question = Object.values(store.get().questions).find((entry) => entry.dealId === dealId)!;
  const conversation = convKey({ kind: 'deal', dealId });
  const entry = (verdict: 'yes' | 'no') => ({
    answer: 'm1', question: question.id, text: 'Proposal', verdict: { verdict, why: verdict },
  });
  const failure = fail({ kind: 'failed', message: 'storage refused' });
  const proposal = { answer: 'm1', question: question.id, text: 'Proposal', proposed: true as const, order: 0 };
  await store.keepSuggested(conversation, proposal);
  vi.spyOn(home, 'saveSuggested').mockResolvedValueOnce(failure as never);

  await store.keepSuggested(conversation, entry('yes'));
  const saved = await store.keepSuggested(conversation, entry('no'));
  expect(saved).toEqual({ ok: true, value: undefined });
  await store.loadConversations();

  expect(store.get().suggested[conversation]?.map((fact) => fact.verdict?.verdict)).toEqual(['no']);
});

it('keeps the newest of two unsaved verdicts when Retry saves the older one first', async () => {
  const made = make();
  const home = localConversations(made.store.services.local);
  const store = new Store({ ...made.store.services, conversations: home });
  onTestFinished(() => store.dispose());
  const dealId = await largeDeal({ ...made, store });
  const question = Object.values(store.get().questions).find((entry) => entry.dealId === dealId)!;
  const conversation = convKey({ kind: 'deal', dealId });
  const entry = (verdict: 'yes' | 'no') => ({
    answer: 'm1', question: question.id, text: 'Proposal', verdict: { verdict, why: verdict },
  });
  const proposal = { answer: 'm1', question: question.id, text: 'Proposal', proposed: true as const, order: 0 };
  await store.keepSuggested(conversation, proposal);
  const failure = fail({ kind: 'failed', message: 'storage refused' });
  vi.spyOn(home, 'saveSuggested').mockResolvedValueOnce(failure as never).mockResolvedValueOnce(failure as never);

  await store.keepSuggested(conversation, entry('yes'));
  await store.keepSuggested(conversation, entry('no'));
  const notice = store.get().ui.toasts.find(({ text }) => text.startsWith('Conversation not saved'));
  await runNoticeAction(store, notice?.action);
  await store.loadConversations();

  expect(store.get().suggested[conversation]?.map((fact) => fact.verdict?.verdict)).toEqual(['no']);
});
