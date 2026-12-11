import { expect, it, vi } from 'vitest';
import { CreateQuestion, DeleteQuestion } from '../../src/app/commands/questions';
import { retryReply } from '../../src/app/conversationControls';
import { queueConversation } from '../../src/app/conversationIntake';
import { messageTarget, targetIn } from '../../src/app/conversationMessage';
import { stopQueuedTurn } from '../../src/app/conversationRuns';
import { convKey } from '../../src/app/conversationScope';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealConversation } from '../../src/backend/conversationSave';
import { publishedName } from '../../src/backend/sealedSave';
import type { ConversationHistory } from '../../src/ports/conversations';
import { fail, failureText, ok, resultValue } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { Mem } from '../adapters/memRepo';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';
import { runNoticeAction } from './runNoticeAction';

const exits = ['intake save', 'intake publication', 'queued intake', 'retry save', 'queued retry',
  'deleted question scope', 'queued stop', 'queued peer supersession', 'model success', 'model failure'] as const;

type Exit = typeof exits[number];

const providerFailure = {
  kind: 'failed', message: 'Answer provider (answer-model): The provider refused this exact request.',
} as const;

async function terminalFixture(exit: Exit) {
  const shared = new Mem();
  const local = new Mem();
  let person = 'jdoe';
  const conversations = conversationLog({ shared, local, binding: 'terminal', user: () => person });
  const earlier = gate<void>();
  const answer = vi.fn(async ({ message }: { message: string }) => {
    if (message === 'Earlier') await earlier.promise;
    return exit === 'model failure' ? fail(providerFailure)
      : ok({ text: 'Completed', sources: [] });
  });
  const { store, kv, repo } = make({ conversations, ai: { answer } });
  let id = 0;
  const ids = vi.spyOn(store.services.ids, 'next').mockImplementation((prefix) =>
    `${prefix}_${String(++id).padStart(26, '0')}`);
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Scope question?' }));
  const questionId = Object.values(store.get().questions).find(({ text }) => text === 'Scope question?')!.id;
  const scope = { kind: 'question', dealId, questionId } as const;
  const key = convKey(scope);
  const retrying = exit.includes('retry') || exit === 'deleted question scope';
  const prompt = { id: 'prompt', role: 'me', state: 'done', text: 'Target', at: '2026-01-01' } as const;
  if (retrying) resultValue(await conversations.save(key, [prompt,
    { id: 'reply', role: 'ai', state: 'failed', text: '', at: prompt.at, replyTo: prompt.id }]));
  resultValue(await store.loadConversations());
  return {
    store, kv, repo, shared, local, conversations, answer, earlier, ids, dealId, questionId, scope, key,
    async switchAccount(name: string) {
      const session = resultValue(await store.services.session.load());
      person = name;
      store['applySession']({ ...session, user: { ...session.user, name } });
      resultValue(await store.conversationsRestored());
    },
  };
}

it.each(exits)('settles the exact committed reply on exit through %s', async (exit) => {
  const env = await terminalFixture(exit);
  const { store, conversations, answer, earlier, ids, scope, key } = env;
  const queued = exit.startsWith('queued') || exit === 'deleted question scope';
  let live = true;
  try {
    const first = queued && resultValue(await queueConversation(store, { scope, text: 'Earlier' }, true));
    if (exit.endsWith('save')) {
      const save = conversations.save.bind(conversations);
      vi.spyOn(conversations, 'save').mockImplementationOnce(async (...args) => {
        const result = await save(...args);
        live = false;
        return result;
      });
    }
    if (exit === 'intake publication') {
      const publish = store.publishThread.bind(store);
      vi.spyOn(store, 'publishThread').mockImplementationOnce((...args) => {
        publish(...args);
        live = false;
      });
    }
    const failed = store.get().threads[key]?.find(({ id }) => id === 'reply');
    const operation = failed ? retryReply(store, key, targetIn(store, failed), () => live)
      : queueConversation(store, { scope, text: 'Target' }, true, () => live)
        .then(async (accepted) => resultValue(accepted).done);
    const pending = await vi.waitFor(async () => {
      const history = resultValue(await conversations.history(key));
      const messages = history.filter(({ message }) => message.state === 'pending');
      expect(messages).toHaveLength(queued ? 2 : 1);
      return messages.at(-1)!;
    });
    if (exit === 'deleted question scope') await deleteScopeOnPeer(env);
    else if (exit === 'queued stop') {
      const target = messageTarget(pending.message, pending.event);
      expect(stopQueuedTurn(store, key, target, new Error('Caller left'))).toBe(true);
    } else if (exit === 'queued peer supersession') await supersedeOnPeer(env, pending);
    else if (queued) live = false;
    earlier.resolve();
    if (first) await first.done;
    await operation;
    const history = resultValue(await conversations.history(key));
    const terminals = terminalSuccessors(history, pending);
    expect(terminals.map(({ message }) => message.state)).toEqual([exit === 'model success' ? 'done' : 'failed']);
    expect(answer.mock.calls.map(([input]) => input.message)).toEqual(
      queued ? ['Earlier'] : exit.startsWith('model') ? ['Target'] : [],
    );
  } finally {
    earlier.resolve();
    await store.quiesce();
    conversations.close();
    ids.mockRestore();
  }
});

const hostClosing = 'The host is closing this Punchlist folder';
const stoppedModel = {
  kind: 'unreachable', reason: 'stopped', message: 'Intelligence could not be reached.',
  cause: `claude (standard): The stand-in could not be reached: ${hostClosing}`,
} as const;

it.each([
  ['notes the model failure', providerFailure, [{ what: 'answering the conversation', text: providerFailure.message }]],
  ['does not note a model call cut by host close', stoppedModel, []],
  ['does not note a stopped command', { kind: 'failed', reason: 'stopped', message: hostClosing }, []],
] as const)('%s and keeps the saved reply blank', async (_name, failure, expectedNotes) => {
  const { store, conversations, scope, key, ids, answer } = await terminalFixture('model failure');
  answer.mockResolvedValueOnce(fail(failure));
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const accepted = resultValue(await queueConversation(store, { scope, text: 'Target' }, true));
    const receipt = resultValue(await accepted.done);
    const failedReply = { state: 'failed', text: '' };
    expect(receipt?.snapshot).toMatchObject(failedReply);
    const history = resultValue(await conversations.history(key));
    expect(history.at(-1)?.message).toMatchObject(failedReply);
    expect(notes.filter(({ what }) => what === 'answering the conversation')).toEqual(expectedNotes);
  } finally {
    installErrorNotes(undefined);
    await store.quiesce();
    conversations.close();
    ids.mockRestore();
  }
});

it.each(['throw', 'return'] as const)('keeps both failures when the model uses %s and the terminal save is refused',
  async (mode) => {
    const { store, conversations, local, scope, ids, answer } = await terminalFixture('model failure');
    const refusal = 'The save service refused this exact write.';
    answer.mockImplementationOnce(async () => {
      vi.spyOn(local, 'publishExclusiveBytes').mockImplementationOnce(() => {
        throw Object.assign(new Error(refusal), { code: 'EACCES', provider: 'Save provider', model: 'save-model' });
      });
      if (mode === 'throw') {
        throw Object.assign(new Error('The provider refused this exact request.'), {
          provider: 'Answer provider', model: 'answer-model',
        });
      }
      return fail(providerFailure);
    });
    try {
      const accepted = resultValue(await queueConversation(store, { scope, text: 'Target' }, true));
      const result = await accepted.done;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const message = failureText(result.error);
      expect(message).toContain(providerFailure.message);
      const saveBranch = message.split(' | ').at(-1);
      expect(saveBranch).toMatch(/^Save provider \(save-model\): /);
      expect(saveBranch?.endsWith(refusal)).toBe(true);
    } finally {
      await store.quiesce();
      conversations.close();
      ids.mockRestore();
    }
  });

it('keeps the exact refused terminal save for Retry after the original account returns', async () => {
  const env = await terminalFixture('intake save');
  const { store, conversations, local, scope, key, ids, answer } = env;
  const save = conversations.save.bind(conversations);
  const original = store.get().user!.name;
  const refusal = 'Local conversation write refused for the terminal reply';
  const publish = vi.spyOn(local, 'publishExclusiveBytes');
  vi.spyOn(conversations, 'save').mockImplementationOnce(async (...args) => {
    const saved = await save(...args);
    await env.switchAccount('another account');
    publish.mockImplementationOnce(() => {
      throw Object.assign(new Error(refusal), { code: 'EACCES' });
    });
    return saved;
  });
  try {
    const accepted = resultValue(await queueConversation(store, { scope, text: 'Target' }, true));
    expect(await accepted.done).toMatchObject({ ok: false, error: { message: expect.stringContaining(refusal) } });
    expect(resultValue(await conversations.load())).toEqual({});
    await env.switchAccount(original);
    const before = resultValue(await conversations.history(key));
    const pending = before.find(({ message }) => message.state === 'pending')!;
    expect(messageTarget(pending.message, pending.event)).toEqual(accepted.reply.target);
    expect(pending.supersededBy).toEqual([]);
    const retry = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry')?.action;
    await runNoticeAction(store, retry);
    const history = resultValue(await conversations.history(key));
    expect(terminalSuccessors(history, pending).map(({ message }) => message.state)).toEqual(['failed']);
    expect(answer).not.toHaveBeenCalled();
  } finally {
    await store.quiesce();
    conversations.close();
    ids.mockRestore();
  }
});

it('returns a non-waiting Retry receipt when the question scope disappears during save', async () => {
  const env = await terminalFixture('retry save');
  const { store, conversations, answer, ids, key } = env;
  const terminalWrite = gate<void>();
  const save = conversations.save.bind(conversations);
  vi.spyOn(conversations, 'save')
    .mockImplementationOnce(async (...args) => {
      const saved = await save(...args);
      await deleteScopeOnPeer(env);
      return saved;
    })
    .mockImplementationOnce(async (...args) => {
      await terminalWrite.promise;
      return save(...args);
    });
  try {
    const failed = store.get().threads[key].find(({ id }) => id === 'reply');
    let accepted: Awaited<ReturnType<typeof retryReply>> | undefined;
    const retry = retryReply(store, key, targetIn(store, failed!), undefined, false).then((result) => {
      accepted = result;
    });
    await vi.waitFor(() => expect(accepted).toBeDefined());
    await retry;
    const receipt = resultValue(accepted!);
    expect(receipt?.snapshot).toMatchObject({ id: 'reply', state: 'pending' });
    terminalWrite.resolve();
    await store.quiesce();
    const history = resultValue(await conversations.history(key));
    const pending = history.find(({ message }) => message.state === 'pending')!;
    expect(receipt?.target).toEqual(messageTarget(pending.message, pending.event));
    expect(terminalSuccessors(history, pending).map(({ message }) => message.state)).toEqual(['failed']);
    expect(answer).not.toHaveBeenCalled();
  } finally {
    terminalWrite.resolve();
    await store.quiesce();
    conversations.close();
    ids.mockRestore();
  }
});

function terminalSuccessors(history: ConversationHistory[], pending: ConversationHistory) {
  const settled = history.find(({ event }) => event.id === pending.event.id)!;
  return history.filter(({ event, message }) =>
    message.state !== 'pending' && settled.supersededBy.some(({ id }) => id === event.id));
}

type TerminalFixture = Awaited<ReturnType<typeof terminalFixture>>;

async function deleteScopeOnPeer({ kv, repo, store, dealId, questionId }: TerminalFixture) {
  const { store: peer } = make({ kv: { shared: kv.shared, local: new Mem() } });
  try {
    await peer.boot();
    await peer.loadDeal(dealId);
    resultValue(await peer.dispatch(DeleteQuestion, { dealId, questionId }));
    resultValue(await repo.sync());
    await vi.waitFor(() => expect(store.get().questions[questionId]).toBeUndefined());
  } finally {
    await peer.quiesce();
  }
}

async function supersedeOnPeer({ shared, store, key }: TerminalFixture, { message, event }: ConversationHistory) {
  const { event: _event, replaces: _replaces, ...content } = message;
  const peer = sealConversation('jdoe', key, content.at, [
    { message: { ...content, text: 'Peer pending version' }, replaces: event },
  ], 100);
  shared.publishExclusiveBytes(publishedName(peer), peer.bytes);
  resultValue(await store.loadConversations());
}
