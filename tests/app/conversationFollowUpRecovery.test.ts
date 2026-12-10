import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Chat } from '../../src/app/actions/chat';
import { CreateQuestion } from '../../src/app/commands/questions';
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


async function saveTakenFollowUp(conversations: ReturnType<typeof conversationLog>, dealId: string, question: string) {
  const key = convKey({ kind: 'deal', dealId });
  const pending: KeptMessage = { id: 'reply', role: 'ai', state: 'pending', text: '', at: '2026-01-01' };
  resultValue(await conversations.save(key, [pending]));
  const replaces = conversations.savedEvent(pending)!;
  resultValue(await conversations.save(key, [{ ...pending, state: 'done', text: 'Answer', replaces }], 'jdoe', {
    dealId, taken: [question], suggestions: [],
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
    expect(conversations.followUpStatus!(job.id, 'taken')).toBe('ready');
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
    expect(conversations.followUpStatus!(job.id, 'taken')).toBe('ready');
    expect(dealQuestions(store.get(), dealId)).toEqual([]);

    list.mockRestore();
    await runConversationFollowUps(store);
    expect(conversations.followUpStatus!(job.id, 'taken')).toBe('done');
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
    expect(conversations.followUpStatus!(job.id, 'suggestions')).toBe('ready');
  } finally {
    await store.quiesce();
    conversations.close();
  }
});
