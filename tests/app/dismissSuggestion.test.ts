// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { convKey, suggestions } from '../../src/app/conversations';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { windowCatalog } from '../../src/app/windowCatalog';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail } from '../../src/domain/result';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { Mem } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { CreateQuestion } from '../../src/app/commands/questions';
import { deal, make } from './importKit';

const at = '2026-11-01T00:00:00Z';
function exchange(index: number): Message[] {
  const askedAt = new Date(Date.parse(at) + index * 2).toISOString();
  const answeredAt = new Date(Date.parse(askedAt) + 1).toISOString();
  return [
    { id: `prompt-${index}`, text: 'Is it signed?', role: 'me', state: 'done', at: askedAt },
    { id: `answer-${index}`, text: 'Signed on Monday.', role: 'ai', state: 'done', at: answeredAt },
  ];
}

function dismiss(store: Store, answerId: string, questionId: string) {
  return windowCatalog(store).dispatch({ name: 'DismissSuggestion', input: { answerId, questionId } });
}

async function proposed() {
  const { store } = make();
  const dealId = await deal(store);
  const scope = { kind: 'deal', dealId } as const;
  const key = convKey(scope);
  const text = 'Please provide the executed agreement.';
  val(await store.dispatch(CreateQuestion, { dealId, text }));
  const question = Object.values(store.get().questions).find((record) => record.text === text)!.id;
  const messages = exchange(0);
  const answer = messages[1].id;
  const port = localConversations(store.services.local);
  store.setThread(key, messages);
  const entry = { answer, question, text, proposed: true, order: 0 } as const;
  val(await store.keepSuggested(key, entry));
  expect(suggestions(store.get(), scope).get(answer)).toEqual([question]);
  return { store, port, scope, key, entry, answer, question };
}

it('keeps one dismissal through concurrent repeats and reload, and removes the card', async () => {
  const { store, scope, key, entry, answer, question } = await proposed();
  const writes = vi.spyOn(store.services.local, 'write');
  const results = await Promise.all([dismiss(store, answer, question), dismiss(store, answer, question)]);
  expect(results.map(({ ok }) => ok)).toEqual([true, true]);
  expect(suggestions(store.get(), scope).size).toBe(0);
  const again = new Store(store.services);
  await again.boot();
  await again.loadDeal(scope.dealId);
  val(await again.conversationsRestored());
  expect(again.get().suggested[key]).toEqual([{ ...entry, putAway: true }]);
  expect(suggestions(again.get(), scope).size).toBe(0);
  val(await dismiss(again, answer, question));
  expect(writes.mock.calls.filter(([name]) => name === 'threadsSuggested')).toHaveLength(1);
  expect(again.get().questions[question]).toMatchObject({ response: '', status: 'open' });
});

it('uses the question’s deal when recovery copies an answer id to another conversation', async () => {
  const { store, scope, key, entry, answer } = await proposed();
  val(await store.dispatch(CreateQuestion, { dealId: scope.dealId, text: 'Which date did it close?' }));
  const recovered = Object.values(store.get().questions).find(({ id }) => id !== entry.question)!;
  const olderKey = convKey({ kind: 'deal', dealId: 'd_01HZZZZZZZZZZZZZZZZ0000099' });
  const messages = store.get().threads[key];
  store.publishThreads({ [olderKey]: messages, [key]: messages });
  val(await dismiss(store, answer, recovered.id));
  expect(store.get().suggested[olderKey]).toBeUndefined();
  expect(store.get().suggested[key]).toContainEqual({ answer, question: recovered.id, putAway: true });
});

it('retries the exact refused dismissal after reloading the conversation', async () => {
  const { store, port, scope, key, entry, answer, question } = await proposed();
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((name, value) => name === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(name, value));
  expect(await dismiss(store, answer, question)).toMatchObject({ ok: false, error: { kind: 'storageFull' } });
  expect(val(await port.loadSuggested())[key]).toEqual([entry]);
  val(await store.loadConversations());
  expect(suggestions(store.get(), scope).size).toBe(0);
  const retry = store.get().ui.toasts.find(({ text }) => text.startsWith('Conversation not saved'))?.action;
  expect(retry?.label).toBe('Retry');
  refusal.mockRestore();
  retry!.run!();
  await store.quiesce();
  expect(val(await port.loadSuggested())[key]).toEqual([{ ...entry, putAway: true }]);
});

it('accepts a locally kept dismissal without a proposal and shares it when the folder returns', async () => {
  const { store } = make();
  const shared = new Mem();
  const pc = (installId: string) => conversationLog({
    shared, local: new Mem(), installId, user: () => 'reader', pollMs: 10,
  });
  const key = convKey({ kind: 'deal', dealId: 'deal' });
  const officePort = pc('office');
  val(await officePort.save(key, exchange(0)));
  const office = new Store({ ...store.services, conversations: officePort });
  const home = new Store({ ...store.services, local: new MemoryLocal(), conversations: pc('home') });
  vi.useFakeTimers({ toFake: ['setInterval'] });
  try {
    await office.boot();
    await home.boot();
    val(await home.conversationsRestored());
    const answer = 'answer-0';
    const question = 'question-0';
    vi.spyOn(shared, 'append').mockImplementationOnce(() => { throw new Error('Folder unavailable'); });
    val(await dismiss(office, answer, question));
    const dismissal = { answer, question, putAway: true };
    expect(office.get().suggested[key]).toEqual([dismissal]);
    expect(office.get().ui.toasts).toContainEqual(expect.objectContaining({
      text: expect.stringContaining('It is kept on this PC'), action: undefined,
    }));
    expect(home.get().suggested[key]).toBeUndefined();
    expect(val(await officePort.loadSuggested())[key]).toEqual([dismissal]);
    await vi.advanceTimersByTimeAsync(10);
    expect(home.get().suggested[key]).toEqual([dismissal]);
    val(await office.keepSuggested(key, { answer, question, text: 'Is it signed?', proposed: true, order: 0 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(home.get().suggested[key]).toEqual([{ ...dismissal, text: 'Is it signed?', proposed: true, order: 0 }]);
  } finally {
    vi.useRealTimers();
  }
});

it('retains all 2,500 catalog dismissals across a segmented log reload', async () => {
  const { store: base } = make();
  const shared = new Mem();
  const options = { shared, installId: 'office', user: () => 'reader', segmentBytes: 16_384 };
  const port = conversationLog({ ...options, local: new Mem() });
  const store = new Store({ ...base.services, conversations: port });
  const key = convKey({ kind: 'deal', dealId: 'deal' });
  const messages = Array.from({ length: 100 }, (_, index) => exchange(index)).flat();
  val(await port.save(key, messages));
  await store.boot();
  const questions = portfolioQuestions();
  expect(questions.length).toBeGreaterThan(2000);
  const entries = Array.from({ length: 2500 }, (_, index): SuggestedEntry => ({
    answer: `answer-${Math.floor(index / 25)}`, question: `question-${index % questions.length}`, putAway: true,
  }));
  for (const { answer, question } of entries) val(await dismiss(store, answer, question));
  expect(shared.list().length).toBeGreaterThan(1);
  const reader = conversationLog({ ...options, installId: 'home', local: new Mem() });
  const pairs = (facts: SuggestedEntry[]) => facts.map(({ answer, question, putAway }) =>
    JSON.stringify([answer, question, putAway])).sort();
  expect(pairs(val(await reader.loadSuggested())[key])).toEqual(pairs(entries));
});
