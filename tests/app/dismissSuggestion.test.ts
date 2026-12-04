// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dismissAndCheckPane } from '../../src/app/dismissInWindow';
import { convKey } from '../../src/app/conversations';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions, type Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { suggestedCards } from '../../src/app/suggestedQuestion';
import { localConversations } from '../../src/app/threads';
import { windowCatalog } from '../../src/app/windowCatalog';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail, signedOut } from '../../src/domain/result';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { Mem } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { deferred } from '../fixtures/deferred';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { CreateQuestion } from '../../src/app/commands/questions';
import { deal, make } from './importKit';
import { runNoticeAction } from './runNoticeAction';

const at = '2026-11-01T00:00:00Z';
const otherDeal = 'd_01HZZZZZZZZZZZZZZZZ0000099';
function exchange(index: number): Message[] {
  const askedAt = new Date(Date.parse(at) + index * 2).toISOString();
  const answeredAt = new Date(Date.parse(askedAt) + 1).toISOString();
  return [
    { id: `prompt-${index}`, text: 'Is it signed?', role: 'me', state: 'done', at: askedAt },
    { id: `answer-${index}`, text: 'Signed on Monday.', role: 'ai', state: 'done', at: answeredAt },
  ];
}

function dismiss(store: Store, conversation: string, answerId: string, questionId: string) {
  return windowCatalog(store).dispatch({ name: 'DismissSuggestion', input: { conversation, answerId, questionId } });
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
  expect(suggestedCards(store.get(), key).cards.get(answer)).toMatchObject([{ question: { id: question } }]);
  return { store, port, scope, key, entry, answer, question };
}

it('keeps one dismissal through concurrent repeats and reload, and removes the card', async () => {
  const { store, scope, key, entry, answer, question } = await proposed();
  const writes = vi.spyOn(store.services.local, 'write');
  const results = await Promise.all([dismiss(store, key, answer, question), dismiss(store, key, answer, question)]);
  expect(results.map(({ ok }) => ok)).toEqual([true, true]);
  expect(suggestedCards(store.get(), key).cards.size).toBe(0);
  const again = new Store(store.services);
  await again.boot();
  await again.loadDeal(scope.dealId);
  val(await again.conversationsRestored());
  expect(again.get().suggested[key]).toEqual([{ ...entry, putAway: true }]);
  expect(suggestedCards(again.get(), key).cards.size).toBe(0);
  val(await dismiss(again, key, answer, question));
  expect(writes.mock.calls.filter(([name]) => name === 'threadsSuggested')).toHaveLength(1);
  expect(again.get().questions[question]).toMatchObject({ response: '', status: 'open' });
});

it.each(['missing', 'another deal'])('refuses a question id from %s when the deal is loaded', async (source) => {
  const { store, port, scope, key, entry, answer } = await proposed();
  const questionId = source === 'missing'
    ? 'q_01HZZZZZZZZZZZZZZZZ0000099'
    : await questionOnAnotherDeal(store);
  expect(store.get().dealLoad[scope.dealId]).toBe('loaded');
  expect(await dismiss(store, key, answer, questionId)).toMatchObject({
    ok: false, error: { kind: 'notFound' },
  });
  expect(val(await port.loadSuggested())[key]).toEqual([entry]);
});

async function questionOnAnotherDeal(store: Store) {
  const name = 'Project Another Deal';
  val(await store.dispatch(CreateDeal, { name, folders: [] }));
  const dealId = Object.values(store.get().deals).find((deal) => deal.name === name)!.id;
  await store.loadDeal(dealId, { gaps: false });
  val(await store.dispatch(CreateQuestion, { dealId, text: 'Which records were provided?' }));
  return dealQuestions(store.get(), dealId)[0].id;
}

it('uses the requested conversation when two conversations share an answer id', async () => {
  const { store, key, entry, answer } = await proposed();
  const olderKey = convKey({ kind: 'deal', dealId: otherDeal });
  const messages = store.get().threads[key];
  store.publishThreads({ [olderKey]: messages, [key]: messages });
  val(await dismiss(store, olderKey, answer, entry.question));
  expect(store.get().suggested[olderKey]).toEqual([{ answer, question: entry.question, putAway: true }]);
  expect(store.get().suggested[key]).toEqual([entry]);
});

it('discovers and dismisses a saved suggestion from a cold hosted catalog', async () => {
  const { store, key, answer, question } = await proposed();
  const port = localConversations(store.services.local);
  const history = deferred<void>();
  const cold = new Store({
    ...store.services,
    conversations: {
      ...port,
      async load() {
        await history.promise;
        return port.load();
      },
    },
  });
  await cold.boot();
  const peer = createCatalogSession(cold, { kind: 'outside' });
  try {
    expect(cold.get().threads[key]).toBeUndefined();
    expect(peer.describe().find(({ name }) => name === 'DismissSuggestion')).toMatchObject({
      kind: 'action', confirms: false, inputSchema: { required: ['conversation', 'answerId', 'questionId'] },
    });
    const input = { conversation: key, answerId: answer, questionId: question };
    expect(await peer.dispatch({ name: 'DismissSuggestion', input: { ...input, conversation: 'invalid' } }))
      .toMatchObject({ ok: false, error: { kind: 'notFound' } });
    const dismissal = peer.dispatch({ name: 'DismissSuggestion', input });
    expect(await Promise.race([dismissal, new Promise((resolve) => setImmediate(resolve, 'pending'))])).toBe('pending');
    history.resolve();
    val(await dismissal);
    expect(val(await peer.dispatch({ name: 'ReadSuggestions', input: { conversation: key } }))).toMatchObject({
      kind: 'action', data: { [answer]: [{ question, putAway: true, visible: false }] },
    });
  } finally {
    history.resolve();
    peer.dispose();
    await cold.dispose();
  }
});

it('retries the exact refused dismissal after reloading the conversation', async () => {
  const { store, port, key, entry, answer, question } = await proposed();
  const local = store.services.local;
  const write = local.write.bind(local);
  const refusal = vi.spyOn(local, 'write').mockImplementation((name, value) => name === 'threadsSuggested'
    ? fail({ kind: 'storageFull', message: 'Disk full' }) : write(name, value));
  store.ui({ side: { kind: 'question', id: question, answer } });
  expect(await dismissAndCheckPane(store, key, answer, question)).toBe(true);
  expect(val(await port.loadSuggested())[key]).toEqual([entry]);
  val(await store.loadConversations());
  expect(suggestedCards(store.get(), key).cards.size).toBe(0);
  const retry = store.get().ui.toasts.find(({ text }) => text.startsWith('Conversation not saved'))?.action;
  expect(retry?.label).toBe('Retry');
  refusal.mockRestore();
  val(await runNoticeAction(store, retry));
  expect(val(await port.loadSuggested())[key]).toEqual([{ ...entry, putAway: true }]);
});

it('leaves a newly opened pane in place when a dismissal finishes', async () => {
  const { store, key, answer, question } = await proposed();
  store.ui({ side: { kind: 'question', id: question, answer } });
  const result = dismissAndCheckPane(store, key, answer, question);
  const otherPane = { kind: 'question', id: question, answer: 'another-answer' } as const;
  store.ui({ side: otherPane });
  expect(await result).toBe(false);
  expect(store.get().ui.side).toBe(otherPane);
  expect(suggestedCards(store.get(), key).cards.size).toBe(0);
});

it('keeps the pane open when admission refuses a dismissal before the card is hidden', async () => {
  const { store, key, answer, question } = await proposed();
  store.ui({ side: { kind: 'question', id: question, answer } });
  vi.spyOn(store, 'commandAdmission').mockReturnValue(fail(signedOut('Sign in to make changes')));

  expect(await dismissAndCheckPane(store, key, answer, question)).toBe(false);
  expect(suggestedCards(store.get(), key).cards.get(answer)).toMatchObject([{ question: { id: question } }]);
});

it('accepts a locally kept dismissal without a proposal and shares it when the folder returns', async () => {
  const { store } = make();
  const shared = new Mem();
  const pc = (installId: string) => conversationLog({
    shared, local: new Mem(), installId, user: () => 'reader', pollMs: 10,
  });
  const key = convKey({ kind: 'deal', dealId: otherDeal });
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
    val(await dismiss(office, key, answer, question));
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
  const dealId = await deal(store);
  const key = convKey({ kind: 'deal', dealId });
  const answerCount = 101;
  const messages = Array.from({ length: answerCount }, (_, index) => exchange(index)).flat();
  val(await port.save(key, messages));
  val(await store.loadConversations());
  const rows = portfolioQuestions().map((text, index) => ({
    n: index + 1, text, response: '', askedBy: '', received: '', workstream: '', priority: '' as const,
    respondedBy: '', responded: '', status: '' as const,
  }));
  val(await store.dispatch(ImportQuestions, { dealId, rows }));
  const questions = dealQuestions(store.get(), dealId);
  expect(questions.length).toBeGreaterThan(2000);
  const entries = Array.from({ length: 2500 }, (_, index): SuggestedEntry => ({
    answer: `answer-${index % answerCount}`, question: questions[index % questions.length].id, putAway: true,
  }));
  for (const { answer, question } of entries) val(await dismiss(store, key, answer, question));
  expect(shared.list().length).toBeGreaterThan(1);
  const reader = conversationLog({ ...options, installId: 'home', local: new Mem() });
  const pairs = (facts: SuggestedEntry[]) => facts.map(({ answer, question, putAway }) =>
    JSON.stringify([answer, question, putAway])).sort();
  expect(pairs(val(await reader.loadSuggested())[key])).toEqual(pairs(entries));
});
