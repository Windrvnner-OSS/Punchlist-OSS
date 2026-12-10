import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Chat } from '../../src/app/actions/chat';
import { CreateQuestion } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { runConversationFollowUps } from '../../src/app/conversationFollowUps';
import { convKey } from '../../src/app/conversationScope';
import { dealQuestions } from '../../src/app/state';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail, ok, resultValue } from '../../src/domain/result';
import type { AiService, KeptMessage } from '../../src/ports';
import { Mem } from '../adapters/memRepo';
import { gate } from '../fixtures/gate';
import { ask } from './conversationFixtures';
import { deal, make } from './conversationsKit';

it('recovers taken questions and frozen suggestions once after local commit and a restart', async () => {
  const shared = new Mem();
  const local = new Mem();
  const open = () => conversationLog({
    shared, local, binding: 'fixture', user: () => 'jdoe', install: { id: 'origin', owns: () => true },
  });
  const waiting = vi.spyOn(shared, 'publishExclusiveBytes').mockImplementation(() => {
    throw Object.assign(new Error('Folder full'), { code: 'ENOSPC' });
  });
  const suggestQuestion = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  const conversations = open();
  const first = make({ conversations, ai: {
    answer: async () => ok({ text: 'The agreement is signed.', questions: ['When is payment due?'], sources: [] }),
    suggestQuestion,
  } });
  const dealId = await deal(first.store);
  resultValue(await first.store.dispatch(CreateQuestion, { dealId, text: 'Is the agreement signed?' }));
  const scope = { kind: 'deal', dealId } as const;
  await ask(first.store, scope, 'Review this agreement');
  expect(first.store.get().threads[convKey(scope)].at(-1)?.text).toBe('The agreement is signed.');
  expect(suggestQuestion).not.toHaveBeenCalled();
  await first.store.quiesce();
  conversations.close();
  waiting.mockRestore();

  const second = make({ kv: first.kv, conversations: open(), ai: { suggestQuestion } });
  await second.store.boot();
  await vi.waitFor(() => {
    expect(dealQuestions(second.store.get(), dealId).map(({ text }) => text)).toContain('When is payment due?');
    expect(second.store.get().suggested[convKey(scope)]).toHaveLength(1);
  });
  expect(suggestQuestion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    questions: [expect.objectContaining({ text: 'Is the agreement signed?' })],
  }));
  await second.store.loadConversations();
  await second.store.quiesce();
  expect(suggestQuestion).toHaveBeenCalledTimes(1);
});

it('keeps a proposal associated with its own answer when a sibling is on display', async () => {
  const shared = new Mem();
  const open = () => conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const conversations = open();
  const suggestQuestion = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  const first = make({ conversations, ai: {
    answer: async () => ok({ text: 'The agreement is signed.', sources: [] }),
    suggestQuestion,
  } });
  const dealId = await deal(first.store);
  resultValue(await first.store.dispatch(CreateQuestion, { dealId, text: 'Is the agreement signed?' }));
  const scope = { kind: 'deal', dealId } as const;
  const key = convKey(scope);
  await ask(first.store, scope, 'Review this agreement');
  await vi.waitFor(() => expect(first.store.get().suggested[key]).toHaveLength(1));
  const [proposal] = first.store.get().suggested[key];
  const history = resultValue(await conversations.history(key));
  const original = history.find(({ message }) => message.state === 'pending')!;
  const answer = history.find(({ message }) => message.text === 'The agreement is signed.')!;
  expect(proposal.answerVersion).toBe(`${answer.event.id}:${answer.event.digest}`);
  const peer = open();
  await peer.save(key, [{ ...answer.message, replaces: original.event, text: 'The agreement is unsigned.' }]);
  await first.store.loadConversations();
  const messages = first.store.get().threads[key].filter(({ role }) => role === 'ai');
  expect(messages.map(({ text }) => text)).toEqual(['The agreement is signed.', 'The agreement is unsigned.']);
  expect(first.store.get().suggested[key][0].answerVersion).toBe(proposal.answerVersion);
  peer.close();
  await first.store.quiesce();
});

it('waits for its own saved suggestions without waiting for another chat', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const started = gate<void>();
  const release = gate<void>();
  const { store } = make({ conversations, ai: {
    answer: async ({ message }) => ok({ text: message, sources: [] }),
    suggestQuestion: async ({ answer, questions }) => {
      if (answer === 'Check the payment date') {
        started.resolve();
        await release.promise;
      }
      return ok(questions.map(({ id }) => id));
    },
  } });
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
  let returned = false;
  const first = Chat.run(store, { dealId, message: 'Check the payment date' }).then((result) => {
    returned = true;
    return result;
  });
  try {
    await started.promise;
    await setImmediate();
    expect(returned).toBe(false);
    const second = resultValue(await Chat.run(store, { dealId, message: 'Read the payment terms' }));
    expect(second.suggestions).toEqual([expect.objectContaining({ text: 'When is payment due?' })]);
  } finally {
    release.resolve();
    await first;
    await store.quiesce();
    conversations.close();
  }
  expect(resultValue(await first).suggestions).toEqual([expect.objectContaining({ text: 'When is payment due?' })]);
});


async function saveTakenFollowUp(
  conversations: ReturnType<typeof conversationLog>, dealId: string, ...questions: string[]
) {
  const key = convKey({ kind: 'deal', dealId });
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  resultValue(await conversations.save(key, [pending]));
  const replaces = conversations.savedEvent(pending)!;
  resultValue(await conversations.save(key, [{ ...pending, state: 'done', text: 'Answer', replaces }], 'jdoe', {
    dealId, taken: questions, suggestions: [],
  }));
  return conversations.followUps!()[0];
}

it('checks whether recovery is still current after reading dispatch proof', async () => {
  const shared = new Mem();
  const conversations = conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const { store } = make({ conversations });
  const dealId = await deal(store);
  const job = await saveTakenFollowUp(conversations, dealId, 'When is payment due?');
  const readProof = shared.readPublishedBytes.bind(shared);
  const proof = vi.spyOn(shared, 'readPublishedBytes').mockImplementation((name) => {
    readOnly.mockReturnValue('Sign in to make changes');
    return readProof(name);
  });
  const readOnly = vi.spyOn(store, 'readOnly');
  try {
    await runConversationFollowUps(store);
    expect(proof).toHaveBeenCalled();
    expect(conversations.followUpStatus!(job.id, 'taken').kind).toBe('ready');
    expect(dealQuestions(store.get(), dealId)).toEqual([]);
  } finally {
    proof.mockRestore();
    readOnly.mockRestore();
    await store.quiesce();
    conversations.close();
  }
});

it('keeps the claim ready after a failed deal load and imports once after storage recovers', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const first = make();
  const dealId = await deal(first.store);
  await first.store.quiesce();
  const { store, repo } = make({ kv: first.kv, conversations });
  await store.boot();
  const question = 'When is payment due?';
  const job = await saveTakenFollowUp(conversations, dealId, question);
  const list = vi.spyOn(repo, 'list').mockResolvedValue(fail({ kind: 'failed', message: 'Storage read failed' }));
  try {
    await runConversationFollowUps(store);
    expect(store.get().deals[dealId]).toBeDefined();
    expect(store.get().dealLoad[dealId]).toBe('failed');
    expect(conversations.followUpStatus!(job.id, 'taken').kind).toBe('ready');
    expect(dealQuestions(store.get(), dealId)).toEqual([]);

    list.mockRestore();
    await runConversationFollowUps(store);
    expect(conversations.followUpStatus!(job.id, 'taken').kind).toBe('done');
    await runConversationFollowUps(store);
    expect(dealQuestions(store.get(), dealId).map(({ text }) => text)).toEqual([question]);
  } finally {
    list.mockRestore();
    await store.quiesce();
    conversations.close();
  }
});

it('keeps frozen suggestions ready while the suggestion service is unavailable', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const { store } = make({ conversations, ai: {
    answer: async () => ok({ text: 'Payment is due on signing.', sources: [] }),
    suggestQuestion: undefined,
  } });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
    await ask(store, { kind: 'deal', dealId }, 'Review the payment terms');
    const [job] = conversations.followUps!();
    expect(conversations.followUpStatus!(job.id, 'suggestions').kind).toBe('ready');
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('releases a failed frozen model call and resumes with identical inputs exactly once', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const suggestQuestion = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  suggestQuestion.mockResolvedValueOnce(fail({
    kind: 'failed', message: 'Provider (model-id) failed', cause: 'Exact upstream text',
  }));
  const { store } = make({ conversations, ai: {
    answer: async () => ok({ text: 'Payment is due on signing.', sources: [] }), suggestQuestion,
  } });
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
    const scope = { kind: 'deal', dealId } as const;
    await ask(store, scope, 'Review the payment terms');
    const [job] = conversations.followUps!();
    expect(conversations.followUpStatus!(job.id, 'suggestions')).toMatchObject({ kind: 'ready' });
    expect(store.get().ui.toasts.map(({ text }) => text)).toContainEqual(
      expect.stringMatching(/suggestions.*Provider \(model-id\).*Exact upstream text/),
    );
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Is there a late fee?' }));
    await runConversationFollowUps(store);
    await runConversationFollowUps(store);
    expect(suggestQuestion.mock.calls).toEqual([suggestQuestion.mock.calls[0], suggestQuestion.mock.calls[0]]);
    expect(store.get().suggested[convKey(scope)]).toHaveLength(1);
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

function takenRows() {
  const requests = [
    'Provide the latest valuation report for', 'Confirm the applicable consent threshold for',
    'Identify the current security agent for', 'Explain the payment schedule in',
  ];
  return Array.from({ length: 2_000 }, (_, index) =>
    `${requests[index % requests.length]} credit facility ${Math.floor(index / requests.length) + 1}?`);
}

it('releases a queued import on account change, then imports all rows with one Undo', async () => {
  let person = 'jdoe';
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => person,
    install: { id: 'origin', owns: () => true },
  });
  const { store, repo } = make({ conversations });
  const dealId = await deal(store);
  const prior = gate<void>();
  const started = gate<void>();
  const transaction = repo.transaction.bind(repo);
  vi.spyOn(repo, 'transaction').mockImplementationOnce(async (input) => {
    started.resolve();
    await prior.promise;
    return transaction(input);
  });
  const get = store.get.bind(store);
  vi.spyOn(store, 'get').mockImplementation(() => ({ ...get(), user: { ...get().user!, name: person } }));
  const rows = takenRows();
  const job = await saveTakenFollowUp(conversations, dealId, ...rows);
  const blocker = store.dispatch(CreateQuestion, { dealId, text: 'Original question' });
  const targets = vi.spyOn(ImportQuestions, 'targets');
  try {
    await started.promise;
    const running = runConversationFollowUps(store);
    await vi.waitFor(() => expect(targets).toHaveBeenCalledTimes(2));
    person = 'other';
    prior.resolve();
    await Promise.all([running, blocker]);
    expect(dealQuestions(store.get(), dealId)).toHaveLength(1);
    expect(conversations.followUps!()).toEqual([]);
    expect(store.get().ui.toasts.map(({ text }) => text).join()).not.toContain('Conversation follow-up');
    await runConversationFollowUps(store);
    person = 'jdoe';
    expect(conversations.followUpStatus!(job.id, 'taken')).toMatchObject({ kind: 'ready' });
    await runConversationFollowUps(store);
    await runConversationFollowUps(store);
    expect(dealQuestions(store.get(), dealId).slice(1).map(({ text }) => text)).toEqual(rows);
    const imports = Object.values(store.get().ops).filter(({ command }) => command === 'ImportQuestions');
    expect(imports).toHaveLength(1);
    resultValue(await store.undo(imports[0].id));
    expect(dealQuestions(store.get(), dealId).map(({ text }) => text)).toEqual(['Original question']);
  } finally {
    targets.mockRestore();
    prior.resolve();
    await store.quiesce();
    conversations.close();
  }
});

it('holds a taken import plan refusal and shows its exact text', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const { store } = make({ conversations });
  const dealId = await deal(store);
  const job = await saveTakenFollowUp(conversations, dealId, 'When is payment due?');
  const reason = 'The plan refused this write';
  const plan = vi.spyOn(ImportQuestions, 'plan').mockReturnValueOnce(fail({ kind: 'rejected', message: reason }));
  // The deal becomes unavailable at the queue boundary, not during the pre-claim checks.
  const targets = vi.spyOn(ImportQuestions, 'targets');
  const get = store.get.bind(store);
  const projected = vi.spyOn(store, 'get').mockImplementation(() => {
    const state = get();
    return targets.mock.calls.length >= 2
      ? { ...state, dealLoad: { ...state.dealLoad, [dealId]: 'failed' } } : state;
  });
  try {
    await runConversationFollowUps(store);
    await runConversationFollowUps(store);
    expect(conversations.followUpStatus!(job.id, 'taken')).toEqual({
      kind: 'held', cause: expect.stringContaining(reason),
    });
    expect(store.get().ui.toasts.map(({ text }) => text)).toContainEqual(expect.stringContaining(reason));
    expect(plan).toHaveBeenCalledTimes(1);
    expect(dealQuestions(store.get(), dealId)).toEqual([]);
  } finally {
    plan.mockRestore();
    targets.mockRestore();
    projected.mockRestore();
    await store.quiesce();
    conversations.close();
  }
});

it('holds a partial proposal save and never reruns the model', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const suggestQuestion = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  const { store } = make({
    conversations, ai: { answer: async () => ok({ text: 'Payment is due.', sources: [] }), suggestQuestion },
  });
  const save = conversations.saveSuggested.bind(conversations);
  const reason = 'Second proposal could not be saved';
  const write = vi.spyOn(conversations, 'saveSuggested').mockImplementationOnce(save)
    .mockResolvedValueOnce(fail({ kind: 'failed', message: reason }));
  try {
    const dealId = await deal(store);
    for (const text of ['When is payment due?', 'Is payment secured?']) {
      resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
    }
    const scope = { kind: 'deal', dealId } as const;
    await ask(store, scope, 'Review payment');
    const [job] = conversations.followUps!();
    expect(conversations.followUpStatus!(job.id, 'suggestions')).toEqual({
      kind: 'held', cause: expect.stringContaining(reason),
    });
    expect(resultValue(await conversations.loadSuggested())[convKey(scope)]).toHaveLength(1);
    await runConversationFollowUps(store);
    expect(suggestQuestion).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('keeps separate notices for identical tagged model errors until each job recovers', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const suggestQuestion = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  const tagged = Object.assign(new Error('Request failed', { cause: new Error('Exact upstream wording') }), {
    provider: 'Example provider', model: 'example-model',
  });
  let failing = true;
  suggestQuestion.mockImplementation(async ({ questions }) => {
    if (failing) throw tagged;
    return ok(questions.map(({ id }) => id));
  });
  const { store } = make({ conversations, ai: {
    answer: async ({ message }) => ok({ text: message, sources: [] }), suggestQuestion,
  } });
  const notices = () => store.get().ui.toasts.filter(({ text }) =>
    /suggestions.*Example provider \(example-model\).*Exact upstream wording/.test(text));
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
    await ask(store, { kind: 'deal', dealId }, 'Review payment');
    await ask(store, { kind: 'deal', dealId }, 'Review the loan');
    expect(conversations.followUps!()).toHaveLength(2);
    expect(notices()).toHaveLength(2);
    failing = false;
    const [first] = conversations.followUps!();
    await runConversationFollowUps(store, first.message.event);
    expect(notices()).toHaveLength(1);
    await runConversationFollowUps(store);
    expect(notices()).toHaveLength(0);
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('releases a stale model result before writing and uses the current service on resume', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe',
    install: { id: 'origin', owns: () => true },
  });
  const started = gate<void>();
  const finish = gate<void>();
  const { store } = make({ conversations, ai: {
    answer: async () => ok({ text: 'Payment is due.', sources: [] }),
    suggestQuestion: async ({ questions }) => {
      started.resolve();
      await finish.promise;
      return ok(questions.map(({ id }) => id));
    },
  } });
  const replacement = vi.fn<NonNullable<AiService['suggestQuestion']>>(async ({ questions }) =>
    ok(questions.map(({ id }) => id)));
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
    const scope = { kind: 'deal', dealId } as const;
    const asking = ask(store, scope, 'Review payment');
    await started.promise;
    store.services.ai.suggestQuestion = replacement;
    finish.resolve();
    await asking;
    const [job] = conversations.followUps!();
    expect(conversations.followUpStatus!(job.id, 'suggestions')).toMatchObject({ kind: 'ready' });
    expect(store.get().suggested[convKey(scope)]).toBeUndefined();
    await runConversationFollowUps(store);
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(store.get().suggested[convKey(scope)]).toHaveLength(1);
  } finally {
    finish.resolve();
    await store.quiesce();
    conversations.close();
  }
});
