import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, onTestFinished, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { ReadSuggestions } from '../../src/app/actions/readSuggestions';
import { CheckSuggestion } from '../../src/app/actions/checkSuggestion';
import {
  CreateQuestion, DeleteQuestion, EditQuestionField, SetQuestionStatus, SetResponse,
} from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversations';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { setSuggestionCheck } from '../../src/app/suggestionCheck';
import { localConversations } from '../../src/app/threads';
import { fail, ok } from '../../src/domain/result';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { val } from '../backend/reviewKit';
import { deferred } from '../fixtures/deferred';
import { largeDeal, make as makeLarge, QUESTIONS } from './dealKit';
import { deal, make } from './importKit';
import { waitForStep } from '../deadlines';

vi.setConfig(processDeadlines('testTimeout'));

const answer = (id: string): Message => ({
  id, role: 'ai', state: 'done', text: `Answer ${id}.`, at: '2026-11-01T00:00:01Z',
});
function exchange(id: string, index = 0): Message[] {
  const at = new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString();
  const reply = { ...answer(id), at };
  return [{ ...reply, id: `ask-${id}`, role: 'me', text: `Question for ${id}.` }, reply];
}
const verdict = { verdict: 'partly', why: 'It names the signed version.' } as const;

function peerFor(store: Store) {
  const peer = createCatalogSession(store);
  onTestFinished(() => peer.dispose());
  return peer;
}

const request = (conversation: string) => ({ name: 'ReadSuggestions', input: { conversation } });

async function openQuestion(store: Store, dealId: string, text: string) {
  val(await store.dispatch(CreateQuestion, { dealId, text }));
  return Object.values(store.get().questions).find((question) => question.text === text)!;
}

async function seeded() {
  const { store, repo } = make();
  onTestFinished(() => store.dispose());
  const dealId = await deal(store);
  const conversation = convKey({ kind: 'deal', dealId, conv: 'c0001' });
  const question = await openQuestion(store, dealId, 'Which version was signed?');
  store.setThread(conversation, exchange('first'));
  val(await store.keepSuggested(conversation, {
    answer: 'first', question: question.id, text: question.text, proposed: true, order: 0,
  }));
  val(await store.keepSuggested(conversation, {
    answer: 'first', question: question.id, text: question.text, verdict,
  }));
  return { store, repo, dealId, conversation, question };
}

it('discovers the hosted read and waits for both conversation restoration and the scoped question load', async () => {
  const { store, repo, dealId, conversation, question } = await seeded();
  const port = localConversations(store.services.local);
  const history = deferred<void>();
  const questions = deferred<void>();
  const started = deferred<void>();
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
  onTestFinished(() => cold.dispose());
  const peer = peerFor(cold);
  const list = repo.list.bind(repo);
  const listSpy = vi.spyOn(repo, 'list').mockImplementation(async (kind, scope) => {
    if (kind === 'question' && scope === dealId) {
      started.resolve();
      await questions.promise;
    }
    return list(kind, scope);
  });
  try {
    await cold.boot();
    expect(cold.get().threads[conversation]).toBeUndefined();
    expect(cold.get().dealLoad[dealId]).toBeUndefined();
    expect(peer.describe().find(({ name }) => name === 'ReadSuggestions')).toMatchObject({
      kind: 'action', confirms: false, inputSchema: { required: ['conversation'] },
    });
    const read = peer.dispatch(request(conversation));
    const nextTurn = new Promise((resolve) => setImmediate(resolve, 'pending'));
    expect(await Promise.race([read, nextTurn])).toBe('pending');
    history.resolve();
    expect(await waitForStep(Promise.race([read, started.promise]),
      'the suggestion read to reply or reach the question load')).toBeUndefined();
    expect(await Promise.race([read, new Promise((resolve) => setImmediate(resolve, 'pending'))])).toBe('pending');
    questions.resolve();
    expect(val(await read)).toEqual({
      kind: 'action',
      data: { first: [{
        conversation, answerId: 'first', questionId: question.id,
        question: question.id, text: question.text, status: 'open', proposed: true, order: 0,
        verdict, putAway: false, visible: true,
      }] },
    });
  } finally {
    history.resolve();
    questions.resolve();
    listSpy.mockRestore();
  }
});

it('restores messages while a refused suggestion read is retried quietly', async () => {
  const { store, conversation, question } = await seeded();
  const port = localConversations(store.services.local);
  const retryStarted = deferred<void>();
  const retry = deferred<void>();
  const load = vi.fn(port.load);
  const loadSuggested = vi.fn(port.loadSuggested)
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Suggestion read refused' }))
    .mockImplementationOnce(async () => {
      retryStarted.resolve();
      await retry.promise;
      return port.loadSuggested();
    });
  const cold = new Store({ ...store.services, conversations: { ...port, load, loadSuggested } });
  onTestFinished(() => cold.dispose());
  try {
    await cold.boot();
    const restored = cold.conversationsRestored();
    await waitForStep(Promise.race([restored, retryStarted.promise]),
      'conversation restoration or the suggestion retry');
    expect(cold.get().threads[conversation]).toEqual(exchange('first'));
    expect(cold.get().suggested[conversation]).toBeUndefined();
    expect(loadSuggested).toHaveBeenCalledTimes(2);
    retry.resolve();
    expect(await restored).toEqual(ok(undefined));
    expect(load).toHaveBeenCalledTimes(1);
    expect(cold.get().suggested[conversation]).toEqual([{
      answer: 'first', question: question.id, text: question.text, proposed: true, order: 0, verdict,
    }]);
    expect(cold.get().ui.toasts).toEqual([]);
  } finally {
    retry.resolve();
  }
});

it('waits for a warm reload’s suggestion retry before reading a newly available conversation', async () => {
  const { store, dealId, question } = await seeded();
  const port = localConversations(store.services.local);
  const loadSuggested = vi.fn(port.loadSuggested);
  const reader = new Store({ ...store.services, conversations: { ...port, loadSuggested } });
  onTestFinished(() => reader.dispose());
  await reader.boot();
  val(await reader.conversationsRestored());
  const conversation = convKey({ kind: 'deal', dealId, conv: 'c0002' });
  const thread = exchange('peer');
  val(await port.save(conversation, thread));
  val(await port.saveSuggested(conversation, { answer: 'peer', question: question.id, putAway: true }));
  const retryStarted = deferred<void>();
  const retry = deferred<void>();
  loadSuggested
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Suggestion read refused' }))
    .mockImplementationOnce(async () => {
      retryStarted.resolve();
      await retry.promise;
      return port.loadSuggested();
    });
  const refresh = reader.loadConversations();
  try {
    await waitForStep(retryStarted.promise, 'the warm suggestion retry to start');
    expect(reader.get().threads[conversation]).toEqual(thread);
    const read = peerFor(reader).dispatch(request(conversation));
    const nextTurn = new Promise((resolve) => setImmediate(resolve, 'pending'));
    expect(await Promise.race([read, nextTurn])).toBe('pending');
    retry.resolve();
    val(await refresh);
    expect(val(await read)).toMatchObject({
      kind: 'action', data: { peer: [{ question: question.id, putAway: true, visible: false }] },
    });
  } finally {
    retry.resolve();
    await refresh;
  }
});

it('keeps a completed restore usable after a background reload fails', async () => {
  const { store, conversation, question } = await seeded();
  const port = localConversations(store.services.local);
  const load = vi.fn(port.load);
  const reader = new Store({ ...store.services, conversations: { ...port, load } });
  onTestFinished(() => reader.dispose());
  await reader.boot();
  val(await reader.conversationsRestored());

  const refusal = fail({ kind: 'unreachable', message: 'Background read refused' });
  load.mockResolvedValueOnce(refusal);
  expect(await reader.loadConversations()).toEqual(refusal);
  expect(await reader.conversationsRestored()).toEqual(ok(undefined));
  expect(val(await peerFor(reader).dispatch(request(conversation)))).toMatchObject({
    data: { first: [{ question: question.id, visible: true }] },
  });
  expect(load).toHaveBeenCalledTimes(2);
});

it('uses a successful background reload after the initial restore failed', async () => {
  const { store, conversation, question } = await seeded();
  const port = localConversations(store.services.local);
  const load = vi.fn(port.load)
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Initial read refused' }));
  const reader = new Store({ ...store.services, conversations: { ...port, load } });
  onTestFinished(() => reader.dispose());
  await reader.boot();

  val(await reader.loadConversations());
  expect(await reader.conversationsRestored()).toEqual(ok(undefined));
  expect(val(await peerFor(reader).dispatch(request(conversation)))).toMatchObject({
    data: { first: [{ question: question.id, visible: true }] },
  });
  expect(load).toHaveBeenCalledTimes(2);
});

it('returns all kept entries with original wording and the window visibility rules', async () => {
  const { store, dealId, conversation, question } = await seeded();
  const answered = await openQuestion(store, dealId, 'Who signed?');
  const edited = await openQuestion(store, dealId, 'When was it signed?');
  const closed = await openQuestion(store, dealId, 'Where was it signed?');
  store.setThread(conversation, [...exchange('first'), ...exchange('second', 1)]);
  for (const [order, target] of [question, answered, edited, closed].entries()) {
    val(await store.keepSuggested(conversation, {
      answer: 'second', question: target.id, text: target.text, proposed: true, order,
    }));
  }
  const peer = peerFor(store);
  expect(val(await peer.dispatch(request(conversation)))).toMatchObject({
    kind: 'action',
    data: { second: expect.arrayContaining([expect.objectContaining({ question: question.id, visible: true })]) },
  });
  val(await store.keepSuggested(conversation, { answer: 'second', question: question.id, putAway: true }));
  val(await store.dispatch(SetResponse, { dealId, questionId: answered.id, response: answer('first').text }));
  val(await store.dispatch(EditQuestionField, {
    dealId, questionId: edited.id, field: 'text', value: 'What time was it signed?',
  }));
  val(await store.dispatch(SetQuestionStatus, { dealId, questionId: closed.id, status: 'closed' }));
  expect(val(await peer.dispatch(request(conversation)))).toEqual({
    kind: 'action',
    data: {
      first: [{
        conversation, answerId: 'first', questionId: question.id,
        question: question.id, text: question.text, status: 'open', proposed: true, order: 0,
        verdict, putAway: false, visible: false,
      }],
      second: [
        {
          conversation, answerId: 'second', questionId: question.id,
          question: question.id, text: question.text, status: 'open', proposed: true,
          order: 0, putAway: true, visible: false,
        },
        {
          conversation, answerId: 'second', questionId: answered.id,
          question: answered.id, text: answered.text, status: 'open', proposed: true,
          order: 1, putAway: false, visible: false,
        },
        {
          conversation, answerId: 'second', questionId: edited.id,
          question: edited.id, text: edited.text, status: 'open', proposed: true,
          order: 2, putAway: false, visible: false,
        },
        {
          conversation, answerId: 'second', questionId: closed.id,
          question: closed.id, text: closed.text, status: 'closed', proposed: true,
          order: 3, putAway: false, visible: false,
        },
      ],
    },
  });
});

it('returns a dismissal recorded without a proposal after its question is deleted', async () => {
  const { store, dealId, conversation } = await seeded();
  const question = await openQuestion(store, dealId, 'Was the signed version filed?');
  val(await store.keepSuggested(conversation, { answer: 'first', question: question.id, putAway: true }));
  val(await store.dispatch(DeleteQuestion, { dealId, questionId: question.id }));
  const outcome = val(await peerFor(store).dispatch(request(conversation)));
  expect(outcome).toMatchObject({
    kind: 'action',
    data: { first: expect.arrayContaining([{
      conversation, answerId: 'first', questionId: question.id,
      question: question.id, status: null, putAway: true, visible: false,
    }]) },
  });
});

it('distinguishes an empty conversation from a missing conversation', async () => {
  const { store } = make();
  onTestFinished(() => store.dispose());
  const dealId = await deal(store);
  const conversation = convKey({ kind: 'deal', dealId, conv: 'c0001' });
  store.setThread(conversation, []);
  const peer = peerFor(store);
  expect(val(await peer.dispatch(request(conversation)))).toEqual({ kind: 'action', data: {} });
  expect(await peer.dispatch(request(convKey({ kind: 'deal', dealId, conv: 'c0002' })))).toMatchObject({
    ok: false, error: { kind: 'notFound' },
  });
});

it('reads every kept pair across 100 answers and 2,000 questions, including 2,500 put away', async () => {
  const made = makeLarge();
  const { store } = made;
  onTestFinished(() => store.dispose());
  const dealId = await largeDeal(made);
  const conversation = convKey({ kind: 'deal', dealId });
  const questions = Object.values(store.get().questions);
  const answers = Array.from({ length: 100 }, (_, index) => answer(`a${index}`));
  const entries: SuggestedEntry[] = answers.flatMap((message) => questions.map(({ id, text }, index) => ({
    answer: message.id, question: id, text, proposed: true, order: index,
    ...(index < 25 ? { putAway: true } : {}),
  })));
  const thread = answers.flatMap(({ id }, index) => exchange(id, index));
  store.publishThreads({ [conversation]: thread }, { [conversation]: entries });
  expect(questions).toHaveLength(QUESTIONS);
  const outcome = val(await peerFor(store).dispatch(request(conversation)));
  expect(outcome.kind).toBe('action');
  if (outcome.kind !== 'action') return;
  const data = outcome.data as Record<string, { question: string; putAway: boolean; visible: boolean }[]>;
  expect(Object.keys(data)).toEqual(answers.map(({ id }) => id));
  const questionIds = questions.map(({ id }) => id);
  for (const message of answers) {
    expect(data[message.id].map(({ question }) => question)).toEqual(questionIds);
    expect(data[message.id].filter(({ putAway }) => putAway)).toHaveLength(25);
  }
  expect(data[answers[99].id].filter(({ visible }) => visible)).toHaveLength(QUESTIONS - 25);
});

it('refuses unrecognized fields on the read action itself', () => {
  const input = request('deal:d1:c1').input;
  expect(ReadSuggestions.input.safeParse(input).success).toBe(true);
  expect(ReadSuggestions.input.safeParse({ ...input, extra: true }).success).toBe(false);
});


it('shows a live check only for the targeted suggestion across deals', async () => {
  const { store, conversation, question, dealId } = await seeded();
  val(await store.dispatch(CreateDeal, { name: 'Other', folders: [] }));
  const otherId = Object.keys(store.get().deals).find((id) => id !== dealId)!;
  await store.loadDeal(otherId);
  const otherChat = convKey({ kind: 'deal', dealId: otherId, conv: 'c0001' });
  // Recovery keeps message IDs and can retain suggestion question IDs it cannot remap.
  await store.tookCopy(dealId, otherId, { [dealId]: otherId });
  const peer = peerFor(store);
  setSuggestionCheck(store, conversation, 'first', question.id, 'asking');
  expect(val(await peer.dispatch(request(conversation)))).toMatchObject({
    data: { first: [{ check: 'asking', conversation, answerId: 'first', questionId: question.id }] },
  });
  expect(val(await peer.dispatch(request(otherChat)))).toMatchObject({
    data: { first: [expect.not.objectContaining({ check: expect.anything() })] },
  });
});

it('shows a live suggestion check only for the selected answer version', async () => {
  const { store, conversation, question } = await seeded();
  const [prompt, reply] = exchange('first');
  const events = [{ id: 'original', digest: 'a' }, { id: 'peer', digest: 'b' }];
  const entries = events.map(({ id, digest }) => ({
    answer: reply.id, answerVersion: `${id}:${digest}`, question: question.id, text: question.text,
    proposed: true as const, order: 0,
  }));
  store.publishThreads({ [conversation]: [prompt, ...events.map((event) => ({ ...reply, event }))] },
    { [conversation]: entries });
  const started = deferred<void>();
  const release = deferred<void>();
  store.services.ai.addresses = async () => {
    started.resolve();
    await release.promise;
    return ok(verdict);
  };
  const checking = CheckSuggestion.run(store, {
    conversation, answerId: reply.id, answerVersion: entries[0].answerVersion, questionId: question.id,
  });
  try {
    await started.promise;
    const cards = val(await ReadSuggestions.run(store, { conversation }));
    expect(cards.first.map(({ answerVersion, check }) => [answerVersion, check])).toEqual([
      ['original:a', 'asking'], ['peer:b', undefined],
    ]);
  } finally {
    release.resolve();
    await checking;
  }
});
