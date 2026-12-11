// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { Chat } from '../../src/app/actions/chat';
import { Chats } from '../../src/app/actions/chats';
import { retryReply } from '../../src/app/conversationControls';
import { targetIn } from '../../src/app/conversationMessage';
import { convKey } from '../../src/app/conversationScope';
import { queueConversation } from '../../src/app/conversationIntake';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealConversation } from '../../src/backend/conversationSave';
import { publishedName } from '../../src/backend/sealedSave';
import { ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { fixture } from '../backend/sharedFolderAdapterKit';
import { gate } from '../fixtures/gate';
import { runNoticeAction } from './runNoticeAction';
import { make } from './conversationsKit';

const scope = { kind: 'all', conv: 'cversion' } as const;
const key = convKey(scope);

async function replying(refuseShared = false) {
  const { folder, privateFolder, shared } = fixture();
  const refusal = refuseShared ? vi.spyOn(folder, 'publishExclusiveBytes').mockImplementation(() => {
    throw Object.assign(new Error('Punchlist folder full'), { code: 'ENOSPC' });
  }) : undefined;
  let person = '';
  const open = () => conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => person });
  const started = gate<void>();
  const release = gate<void>();
  const conversations = open();
  const { store } = make({ conversations, ai: { answer: async () => {
    started.resolve();
    await release.promise;
    return ok({ text: 'Original answer', sources: [] });
  } } });
  await store.boot();
  const session = resultValue(await store.services.session.load());
  person = session.user.name;
  const accepted = resultValue(await queueConversation(store, { scope, text: 'Original question' }, true));
  await started.promise;
  const pending = store.get().threads[key][1];
  return { store, folder, privateFolder, open, session, accepted, pending, release, conversations, refusal,
    switchAccount(name: string) {
      person = name;
      store['applySession']({ ...session, user: { ...session.user, name } });
    },
    selectAccount(name: string) { person = name; },
  };
}

it('completes its exact pending event after a peer reload puts another pending version at the same ID', async () => {
  const { store, folder, open, session, accepted, pending, release, conversations, refusal } = await replying(true);
  expect(folder.list()).toEqual([]);
  const before = open();
  const original = resultValue(await before.load())[key].find(({ id }) => id === pending.id);
  before.close();
  refusal?.mockRestore();
  const peer = sealConversation(session.user.name, key, pending.at,
    [{ message: { ...pending, text: 'Peer pending version' }, replaces: original?.event }], 100);
  folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
  await store.loadConversations();
  release.resolve();
  resultValue(await accepted.done);
  const restarted = open();
  const replies = resultValue(await restarted.load())[key].filter(({ role }) => role === 'ai');
  expect(original).toMatchObject({ state: 'pending', event: { id: expect.any(String), digest: expect.any(String) } });
  const history = resultValue(await restarted.history(key));
  const completion = history.find(({ message }) => message.text === 'Original answer');
  const peerVersion = history.find(({ message }) => message.text === 'Peer pending version');
  expect(history.find(({ message }) => message.state === 'pending' && !message.text)?.supersededBy)
    .toEqual([peerVersion?.event, completion?.event]);
  expect(peerVersion?.supersededBy).toEqual([]);
  expect(replies.map(({ text, state }) => [text, state])).toEqual([
    ['Peer pending version', 'pending'], ['Original answer', 'done'],
  ]);
  restarted.close();
  conversations.close();
});

it('saves to the original account after another account loads mid-reply', async () => {
  const { store, open, session, accepted, release, conversations, switchAccount, selectAccount } = await replying();
  switchAccount('another account');
  await store.conversationsRestored();
  release.resolve();
  resultValue(await accepted.done);
  expect(store.get().threads[key]).toBeUndefined();
  expect(resultValue(await conversations.load())).toEqual({});
  conversations.close();
  selectAccount(session.user.name);
  const restarted = open();
  expect(resultValue(await restarted.load())[key].at(-1)).toMatchObject({ text: 'Original answer', state: 'done' });
  restarted.close();
});

it('keeps the reply through sign-out and restart', async () => {
  const { store, open, session, accepted, release, conversations, selectAccount } = await replying();
  store.services.signin = {
    status: async () => ok({ signedIn: false, waiting: false, sso: true, apiKey: false }),
    signIn: async () => ok(undefined),
    paste: async () => ok(undefined),
  };
  expect(await store.settleSignIn()).toContain('Sign in');
  release.resolve();
  resultValue(await accepted.done);
  await store.quiesce();
  conversations.close();
  selectAccount(session.user.name);
  const restarted = open();
  expect(resultValue(await restarted.load())[key].at(-1)).toMatchObject({ text: 'Original answer', state: 'done' });
  restarted.close();
});

it('offers the exact unsaved completion to Retry when its original account returns', async () => {
  const { store, privateFolder, session, accepted, release, switchAccount } = await replying();
  switchAccount('another account');
  await store.conversationsRestored();
  const refuse = vi.spyOn(privateFolder, 'publishExclusiveBytes').mockImplementation(() => {
    throw Object.assign(new Error('PC disk full'), { code: 'ENOSPC' });
  });
  release.resolve();
  expect(await accepted.done).toMatchObject({ ok: false });
  expect(store.get().threads[key]).toBeUndefined();
  refuse.mockRestore();
  switchAccount(session.user.name);
  await store.conversationsRestored();
  expect(store.get().threads[key].map(({ text }) => text)).toContain('Original answer');
  const retry = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry')?.action;
  expect(retry).toBeDefined();
  await runNoticeAction(store, retry);
  const history = resultValue(await store.services.conversations!.history!(key));
  const original = history.find(({ message }) => message.state === 'pending');
  const answer = history.find(({ message }) => message.text === 'Original answer');
  expect(original?.supersededBy).toEqual([answer?.event]);
  await store.quiesce();
});

it.each(['pending', 'failed'] as const)(
  'keeps a retry of a saved %s reply running across reads and completes its exact occurrence on Stop',
  async (state) => {
    const { folder, privateFolder, shared } = fixture();
    const open = () => conversationLog({
      shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe',
    });
    const original = open();
    const at = '2026-01-01T00:00:00.000Z';
    resultValue(await original.save(key, [
      { id: 'question', role: 'me', state: 'done', text: 'Original question', at },
      { id: 'reply', role: 'ai', state, text: '', at, replyTo: 'question', model: 'standard' },
    ]));
    const [, interrupted] = resultValue(await original.history(key));
    original.close();

    const conversations = open();
    const stopped = gate<void>();
    const { store } = make({ conversations, ai: {
      answer: async () => {
        await stopped.promise;
        return ok({ text: '', sources: [], ending: 'stopped' });
      },
      stop: async () => {
        stopped.resolve();
        return ok(true);
      },
    } });
    const readChat = () => Chats.run(store, { chat: key });
    try {
      await store.boot();
      expect(resultValue(await readChat())).toMatchObject({ messages: [{}, { state: 'failed' }] });
      resultValue(await Chat.run(store, { allDeals: true, chat: key, retry: true, wait: false }));

      expect(resultValue(await readChat())).toMatchObject({ messages: [{}, { state: 'answering' }] });
      expect(store.get().threads[key][1].state).toBe('pending');
      const [, old, retry] = resultValue(await conversations.history(key));
      expect(retry.message).toMatchObject({ id: 'reply', state: 'pending', text: '' });
      expect(retry.event.id).not.toBe(interrupted.event.id);
      expect(retry.event.digest).not.toBe(interrupted.event.digest);
      expect(old).toMatchObject({ event: interrupted.event, supersededBy: [retry.event] });

      expect(resultValue(await Chat.run(store, { allDeals: true, chat: key, stop: true })))
        .toMatchObject({ state: 'done', text: '', ending: 'stopped' });
      const [, originalVersion, retryVersion, completion] = resultValue(await conversations.history(key));
      expect(originalVersion.supersededBy).toEqual([retry.event]);
      expect(retryVersion.supersededBy).toEqual([completion.event]);
      expect(completion.message).toMatchObject({ id: 'reply', state: 'done', text: '', ending: 'stopped' });
    } finally {
      stopped.resolve();
      await store.quiesce();
      conversations.close();
    }
  },
);

const commands = ['ask', 'retry', 'stop'] as const;

it.each(commands)('returns the exact completion for waiting %s beside a peer', async (mode) => {
  const { folder, privateFolder, shared } = fixture();
  const conversations = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
  const started = gate<void>();
  const release = gate<void>();
  const stopping = gate<void>();
  const answer = vi.fn<AiService['answer']>(async () => {
    started.resolve();
    await release.promise;
    return ok({ text: 'Original answer', sources: [] });
  });
  const stop = vi.fn(async (_runId: string) => {
    stopping.resolve();
    await release.promise;
    return ok(true);
  });
  const { store } = make({ conversations, ai: { answer, stop } });
  const input = { allDeals: true, chat: key };
  const at = '2026-01-01T00:00:00.000Z';
  resultValue(await conversations.save(key, [{ id: 'question', role: 'me', state: 'done', text: 'Question', at },
    ...(mode === 'retry' ? [{ id: 'retry', role: 'ai', state: 'failed', text: '', at,
      replyTo: 'question' } as const] : [])]));
  try {
    await store.boot();
    const submitted = Chat.run(store, mode === 'retry' ? { ...input, retry: true }
      : { ...input, message: 'Original question', wait: mode !== 'stop' });
    await started.promise;
    const pending = store.get().threads[key].at(-1)!;
    const original = conversations.savedEvent!(pending)!;
    const version = `${original.id}:${original.digest}`;
    const peer = sealConversation('jdoe', key, at,
      [{ message: { ...pending, text: 'Peer pending version' }, replaces: original }], 100);
    folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
    await store.loadConversations();
    const result = mode === 'stop' ? Chat.run(store, { ...input, stop: true }) : submitted;
    if (mode === 'stop') expect(await Promise.race([result, stopping.promise])).toBeUndefined();
    release.resolve();
    expect(resultValue(await result)).toMatchObject({ text: 'Original answer', state: 'done' });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ runId: version }));
    if (mode === 'stop') expect(stop).toHaveBeenCalledExactlyOnceWith(version);
    expect(store.get().threads[key].filter(({ id }) => id === pending.id).map(({ text }) => text))
      .toEqual(['Peer pending version', 'Original answer']);
  } finally {
    release.resolve();
    await store.quiesce();
    conversations.close();
  }
});

it('shows live research only on the local pending occurrence, not a same-ID peer', async () => {
  const { folder, privateFolder, shared } = fixture();
  const conversations = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
  const started = gate<void>();
  const release = gate<void>();
  const steps = { steps: [], ms: 700 };
  const { store } = make({ conversations, ai: {
    answer: async () => {
      started.resolve();
      await release.promise;
      return ok({ text: 'Original answer', sources: [] });
    },
    research: async () => ok(steps),
  } });
  await store.boot();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const accepted = resultValue(await queueConversation(store, { scope, text: 'Original question' }, true));
    await started.promise;
    const pending = store.get().threads[key].at(-1)!;
    const peer = sealConversation('jdoe', key, pending.at, [
      { message: { ...pending, text: 'Peer pending version' } },
    ], 100);
    folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
    await vi.advanceTimersByTimeAsync(700);
    const transcript = resultValue(await Chats.run(store, { chat: key }));
    if (!('messages' in transcript)) throw new Error('Expected the chat transcript');
    expect(transcript.messages.filter(({ id }) => id === accepted.receipt.messageId)
      .map(({ text, research }) => [text, research])).toEqual([['', steps], ['Peer pending version', undefined]]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await store.quiesce();
    conversations.close();
  }
});

it('returns the saved completion even if a peer supersedes it before the waiting ask returns', async () => {
  const { folder, privateFolder, shared } = fixture();
  const conversations = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
  const { store } = make({ conversations, ai: {
    answer: async () => ok({ text: 'Original answer', sources: [] }),
  } });
  const save = store.saveConversationReply.bind(store);
  vi.spyOn(store, 'saveConversationReply').mockImplementation(async (...args) => {
    const saved = await save(...args);
    const event = resultValue(saved);
    const [chat, message] = args;
    const peer = sealConversation('jdoe', chat, message.at, [
      { message: { ...message, text: 'Peer correction' }, replaces: event },
    ], 100);
    folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
    resultValue(await store.loadConversations());
    return saved;
  });
  try {
    await store.boot();
    const reply = await Chat.run(store, { allDeals: true, message: 'Original question' });
    expect(resultValue(reply)).toMatchObject({ text: 'Original answer', state: 'done' });
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('records the exact prompt version whose text was sent by retry', async () => {
  const { folder, privateFolder, shared } = fixture();
  const conversations = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
  const at = '2026-01-01T00:00:00.000Z';
  const ai = vi.fn(async () => ok({
    text: 'Original answer', sources: [],
    thread: { id: 'kept', model: 'standard', tokens: 20, opened: [], questions: [] },
  }));
  const { store } = make({ conversations, ai: { answer: ai } });
  const prompt = { id: 'question', role: 'me', state: 'done', text: 'Original prompt', at } as const;
  const peer = { ...prompt, text: 'Peer prompt' };
  resultValue(await conversations.save(key, [prompt, peer,
    { id: 'reply', role: 'ai', state: 'failed', text: '', at, replyTo: prompt.id }]));
  try {
    await store.boot();
    resultValue(await Chat.run(store, { allDeals: true, chat: key, retry: true }));
    expect(ai).toHaveBeenCalledWith(expect.objectContaining({ message: peer.text }));
    const [first, second, , , completed] = resultValue(await conversations.history(key));
    expect(completed.message.contextEvents).toEqual([first.event, second.event]);
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('settles a superseded queued reply beside the peer without asking twice', async () => {
  const { store, folder, open, accepted, release, conversations } = await replying();
  const answer = vi.spyOn(store.services.ai, 'answer');
  const text = 'Queued question';
  try {
    const waiting = Chat.run(store, { allDeals: true, chat: key, message: text });
    await vi.waitFor(() => expect(store.get().threads[key]).toHaveLength(4));
    const pending = store.get().threads[key][3];
    const original = conversations.savedEvent!(pending)!;
    const peer = sealConversation('jdoe', key, pending.at, [
      { message: { ...pending, text: 'Peer pending version' }, replaces: original },
    ], 100);
    folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
    resultValue(await store.loadConversations());
    expect(store.get().threads[key][3].text).toBe('Peer pending version');

    release.resolve();
    resultValue(await accepted.done);
    const result = resultValue(await waiting);
    expect(result).toMatchObject({ messageId: pending.id, state: 'failed', text: '' });
    expect(answer).not.toHaveBeenCalled();

    const reopened = open();
    try {
      const messages = resultValue(await reopened.load())[key];
      expect(messages.find((message) => message.id === pending.replyTo)?.text).toBe(text);
      expect(messages.filter(({ id }) => id === pending.id).map(({ text, state }) => [text, state]))
        .toEqual([['Peer pending version', 'pending'], ['', 'failed']]);
      const history = resultValue(await reopened.history(key));
      const peerVersion = history.find(({ message }) => message.text === 'Peer pending version');
      const interrupted = history.find(({ message }) => message.id === pending.id && message.state === 'failed');
      expect(history.find(({ event }) => event.id === original.id)?.supersededBy)
        .toEqual([peerVersion?.event, interrupted?.event]);
      expect(peerVersion?.supersededBy).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    release.resolve();
    await store.quiesce();
    conversations.close();
  }
});

it('settles a superseded queued retry beside the peer without asking twice', async () => {
  const { folder, privateFolder, shared } = fixture();
  const conversations = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
  const at = '2026-01-01T00:00:00.000Z';
  const started = gate<void>();
  const release = gate<void>();
  const answer = vi.fn(async () => {
    started.resolve();
    await release.promise;
    return ok({ text: 'Earlier answer', sources: [] });
  });
  const { store } = make({ conversations, ai: { answer } });
  const prompt = { id: 'question', role: 'me', state: 'done', text: 'Original prompt', at } as const;
  resultValue(await conversations.save(key, [prompt,
    { id: 'reply', role: 'ai', state: 'failed', text: '', at, replyTo: prompt.id }]));
  try {
    await store.boot();
    const first = Chat.run(store, { allDeals: true, chat: key, message: 'Earlier question' });
    await started.promise;
    const failedReply = store.get().threads[key].find(({ id }) => id === 'reply')!;
    const retry = retryReply(store, key, targetIn(store, failedReply));
    const failedEvent = conversations.savedEvent!(failedReply);
    const pendingReply = () => store.get().threads[key].find(({ id }) => id === 'reply')!;
    // The retry's pending version is committed once its saved event differs from the failed reply's.
    await vi.waitFor(() => {
      expect(pendingReply().state).toBe('pending');
      expect(conversations.savedEvent!(pendingReply())).not.toEqual(failedEvent);
    });
    const pending = pendingReply();
    const original = conversations.savedEvent!(pending)!;
    const { event: _event, replaces: _replaces, ...content } = pending;
    const peer = sealConversation('jdoe', key, pending.at, [
      { message: { ...content, text: 'Peer pending version' }, replaces: original },
    ], 100);
    folder.publishExclusiveBytes(publishedName(peer), peer.bytes);
    resultValue(await store.loadConversations());
    release.resolve();
    resultValue(await first);
    expect(resultValue(await retry)?.snapshot).toMatchObject({ id: 'reply', state: 'failed', text: '' });
    expect(answer).toHaveBeenCalledTimes(1);
    const reopened = conversationLog({ shared: folder, local: privateFolder, binding: shared, user: () => 'jdoe' });
    try {
      const replies = resultValue(await reopened.load())[key].filter(({ id }) => id === 'reply');
      expect(replies.map(({ text, state }) => [text, state]))
        .toEqual([['Peer pending version', 'pending'], ['', 'failed']]);
    } finally {
      reopened.close();
    }
  } finally {
    release.resolve();
    await store.quiesce();
    conversations.close();
  }
});
