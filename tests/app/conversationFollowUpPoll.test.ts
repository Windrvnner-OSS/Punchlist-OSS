import { expect, it, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { runConversationFollowUps } from '../../src/app/conversationFollowUps';
import { conversationLog } from '../../src/backend/conversationLog';
import { fail, ok, resultValue } from '../../src/domain/result';
import { Mem } from '../adapters/memRepo';
import { ask, saveTakenFollowUp } from './conversationFixtures';
import { deal, make } from './conversationsKit';

it('does not retry a released model call on idle polls with an unrelated blocked job', async () => {
  const conversations = conversationLog({
    shared: new Mem(), local: new Mem(), binding: 'fixture', user: () => 'jdoe', pollMs: 10,
    install: { id: 'origin', owns: () => true },
  });
  vi.spyOn(conversations, 'watch').mockImplementationOnce(() => () => undefined);
  const suggestQuestion = vi.fn(async () => fail({ kind: 'failed', message: 'Provider refused' }));
  const { store } = make({ conversations, ai: {
    answer: async () => ok({ text: 'Payment is due.', sources: [] }), suggestQuestion,
  } });
  try {
    await store.boot();
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'When is payment due?' }));
    await ask(store, { kind: 'deal', dealId }, 'Review payment');
    await runConversationFollowUps(store);
    const [released] = conversations.followUps!();
    expect(conversations.followUpStatus!(released.id, 'suggestions')).toMatchObject({
      kind: 'ready', cause: expect.stringContaining('Provider refused'),
    });
    const blocked = await saveTakenFollowUp(conversations, 'missing-deal', 'Does the missing deal have security?');
    expect(conversations.followUpStatus!(blocked.id, 'taken')).toEqual({ kind: 'ready', cause: undefined });
    suggestQuestion.mockClear();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reload = vi.fn(() => { void store.loadConversations(); });
    const stop = conversations.watch(reload);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(suggestQuestion).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.useRealTimers();
    }
    let signedIn = true;
    let revision = 1;
    store.services.signin = {
      status: async () => ok({ signedIn, waiting: false, sso: false, apiKey: true, revision }),
      signIn: async () => ok(undefined),
      paste: async () => ok(undefined),
    };
    expect(await store.settleSignIn()).toBeNull();
    signedIn = false;
    expect(await store.settleSignIn()).not.toBeNull();
    signedIn = true;
    revision++;
    expect(await store.settleSignIn()).toBeNull();
    await vi.waitFor(() => expect(suggestQuestion).toHaveBeenCalledTimes(1));
    suggestQuestion.mockClear();
    await ask(store, { kind: 'all', conv: 'cresume' }, 'Review the portfolio');
    await vi.waitFor(() => expect(suggestQuestion).toHaveBeenCalledTimes(1));
  } finally {
    await store.quiesce();
    conversations.close();
  }
});
