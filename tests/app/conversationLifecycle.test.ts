import { ask } from './conversationFixtures';
import { retryConversation, stopConversation } from '../../src/app/conversationControls';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { mockFirstPass } from '../adapters/mocks';
import { convKey, type Scope } from '../../src/app/conversations';
import { fail, ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { conversationLog } from '../../src/backend/conversationLog';
import { disk, Mem } from '../adapters/memRepo';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';

it('asks, shows pending, then the answer; the thread is saved locally and survives a restart', async () => {
  const local = new MemoryLocal();
  const kv = disk();
  const { store, repo } = make({ kv, local });
  const dealId = await deal(store);
  resultValue(await mockFirstPass(repo, dealId));
  for (const row of resultValue(await repo.list('finding', dealId))) {
    await store['reloadRecord']('finding', row.id);
  }
  const scope: Scope = { kind: 'deal', dealId };
  const pending = new Promise<void>((resolve) => {
    const off = store.subscribe((state) => {
      if (state.threads[convKey(scope)]?.[1]?.state !== 'pending') return;
      off();
      resolve();
    });
  });
  const p = ask(store, scope, 'What are the three biggest issues?');
  await pending;
  expect(store.get().threads[convKey(scope)].map((m) => m.state)).toEqual(['done', 'pending']);
  await p;
  const th = store.get().threads[convKey(scope)];
  expect(th[1].state).toBe('done');
  expect(th[1].text).toMatch(/\{[^|]+\|f_/);
  const { store: s2 } = make({ kv, local });
  await s2.boot();
  expect(s2.get().threads[convKey(scope)].length).toBe(2);
});

it('a late answer is applied only to the message it was asked for; a failed one can be retried', async () => {
  let calls = 0;
  const started = gate<void>();
  const held = gate<void>();
  const ai: Partial<AiService> = {
    answer: async () => {
      if (++calls !== 1) return fail({ kind: 'failed', message: 'x' });
      started.resolve();
      await held.promise;
      return ok({ text: 'LATE', sources: [] });
    },
  };
  const { store } = make({ ai });
  const dealId = await deal(store);
  const scope: Scope = { kind: 'deal', dealId };
  const p1 = ask(store, scope, 'first');
  await started.promise;
  // the person clears the thread while the first answer is in flight
  store.setThread(convKey(scope), []);
  held.resolve();
  await p1;
  expect(store.get().threads[convKey(scope)]).toEqual([]);
  await ask(store, scope, 'second');
  const failed = store.get().threads[convKey(scope)][1];
  expect(failed.state).toBe('failed');
  (store.services.ai as any).answer = async () => ok({ text: 'now fine', sources: [] });
  await retryConversation(store, convKey(scope), failed.id);
  expect(store.get().threads[convKey(scope)][1]).toMatchObject({ state: 'done', text: 'now fine' });
});


const scope = { kind: 'all', conv: 'crestored' } as const;
const key = convKey(scope);
const messageId = 'answer';
const attachments = [{ doc: 'terms.pdf', docId: 'terms' }];

async function restoreAnswer(ai: Partial<AiService> = {}) {
  const first = make();
  await first.store.boot();
  const at = first.store.services.clock.now();
  resultValue(await first.store.saveConversationIntake(key, [
    { id: 'question', role: 'me', text: 'Original question', state: 'done', at, attached: attachments },
    { id: messageId, role: 'ai', text: '', state: 'pending', at },
  ]));
  await first.store.quiesce();
  const { store } = make({ local: first.local, kv: first.kv, ai });
  await store.boot();
  resultValue(await store.conversationsRestored());
  expect(store.get().threads[key][1].state).toBe('failed');
  return store;
}

it('keeps an interrupted answer failed when another reply commits in the same thread', async () => {
  const shared = new Mem();
  const local = new Mem();
  const open = () => conversationLog({ shared, local, binding: 'fixture', user: () => 'jdoe' });
  const original = open();
  const at = '2026-01-01';
  resultValue(await original.save(key, [
    { id: 'question', role: 'me', text: 'Original question', state: 'done', at },
    { id: messageId, role: 'ai', text: '', state: 'pending', at, replyTo: 'question' },
  ]));
  original.close();
  const conversations = open();
  const { store } = make({ conversations, ai: { answer: async () => ok({ text: 'New answer', sources: [] }) } });
  try {
    await store.boot();
    resultValue(await store.conversationsRestored());
    expect(store.get().threads[key][1]).toMatchObject({ id: messageId, state: 'failed' });

    await ask(store, scope, 'A new question');

    expect(store.get().threads[key]).toEqual([
      expect.objectContaining({ id: 'question', state: 'done' }),
      expect.objectContaining({ id: messageId, state: 'failed' }),
      expect.objectContaining({ text: 'A new question', state: 'done' }),
      expect.objectContaining({ text: 'New answer', state: 'done' }),
    ]);
  } finally {
    await store.quiesce();
    conversations.close();
  }
});

it('retries an interrupted answer once with its original question, files and run ID', async () => {
  const answer = vi.fn<AiService['answer']>().mockResolvedValue(ok({ text: 'restored', sources: [] }));
  const store = await restoreAnswer({ answer });
  const checking = gate<void>();
  const validates = vi.fn().mockResolvedValueOnce(ok(['terms'])).mockImplementation(async () => {
    await checking.promise;
    return ok([]);
  });
  store.services.docs.unsendable = validates;
  const input: { scope: Scope; messageId: string } = { scope, messageId };
  const run = (target = input) => retryConversation(store, convKey(target.scope), target.messageId);
  expect(await run({ ...input, scope: { ...scope, conv: 'wrong' } })).toMatchObject({ ok: false });
  expect(await run({ ...input, messageId: 'question' })).toMatchObject({ ok: false });
  expect(answer).not.toHaveBeenCalled();
  expect(await run()).toMatchObject({ ok: false });
  expect(store.get().threads[key][1].state).toBe('failed');
  const first = run();
  const duplicate = run();
  await vi.waitFor(() => expect(validates).toHaveBeenCalledTimes(3));
  checking.resolve();
  expect((await Promise.all([first, duplicate])).filter((result) => result.ok)).toHaveLength(1);
  expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    message: 'Original question', attachments, runId: messageId, conversation: key,
  }));
  expect(store.get().threads[key][1]).toMatchObject({ text: 'restored', state: 'done' });
});

it.each(['sign-out', 'replacement', 'changed message'] as const)(
  'refuses a Retry after %s during admission',
  async (change) => {
    const answer = vi.fn<AiService['answer']>();
    const store = await restoreAnswer({ answer });
    const held = gate<void>();
    const entered = gate<void>();
    const toast = vi.spyOn(store, 'toast');
    if (change === 'replacement') {
      vi.spyOn(store, 'conversationsRestored').mockImplementation(async () => {
        entered.resolve();
        await held.promise;
        return ok(undefined);
      });
    } else {
      store.services.docs.unsendable = async () => {
        entered.resolve();
        await held.promise;
        return ok(['terms']);
      };
    }
    let retired = false;
    const pending = retryConversation(store, convKey(scope), messageId, () => !retired);
    expect(await Promise.race([entered.promise, pending])).toBeUndefined();
    if (change === 'replacement') retired = true;
    if (change === 'sign-out') vi.spyOn(store, 'readOnly').mockReturnValue('Sign in');
    if (change === 'changed message') {
      store.publishThread(key, store.get().threads[key].map((message) => ({ ...message })));
    }
    held.resolve();
    expect(await pending).toMatchObject({ ok: false });
    expect(answer).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  },
);

it('only stops a live scoped run once and keeps a newer claim after an earlier Stop settles', async () => {
  const oldAnswer = gate<Awaited<ReturnType<AiService['answer']>>>();
  const nextAnswer = gate<Awaited<ReturnType<AiService['answer']>>>();
  const oldStop = gate<Awaited<ReturnType<NonNullable<AiService['stop']>>>>();
  const nextStop = gate<Awaited<ReturnType<NonNullable<AiService['stop']>>>>();
  const answer = vi.fn<AiService['answer']>()
    .mockReturnValueOnce(oldAnswer.promise).mockReturnValueOnce(nextAnswer.promise);
  const stop = vi.fn<NonNullable<AiService['stop']>>()
    .mockReturnValueOnce(oldStop.promise).mockReturnValueOnce(nextStop.promise);
  const store = await restoreAnswer({ answer, stop });
  store.services.docs.unsendable = async () => ok([]);
  const retry = () => retryConversation(store, convKey(scope), messageId);
  const stopRun = (target: Scope = scope) =>
    stopConversation(store, convKey(target), messageId);
  expect(await stopRun()).toMatchObject({ ok: false });
  expect(stop).not.toHaveBeenCalled();
  const first = retry();
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  expect(await stopRun({ kind: 'all', conv: 'other' })).toMatchObject({ ok: false });
  const stopping = stopRun();
  expect(stop).toHaveBeenCalledExactlyOnceWith(messageId);
  expect(await stopRun()).toMatchObject({ ok: false });
  oldAnswer.resolve(fail({ kind: 'failed', message: 'interrupted' }));
  await first;
  const second = retry();
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
  const nextStopping = stopRun();
  oldStop.resolve(fail({ kind: 'failed', message: 'old Stop failed' }));
  await stopping;
  expect(store.get().threads[key][1].state).toBe('pending');
  expect(await stopRun()).toMatchObject({ ok: false });
  expect(stop.mock.calls).toEqual([[messageId], [messageId]]);
  nextStop.resolve(ok(true));
  await nextStopping;
  nextAnswer.resolve(ok({ text: 'partial answer', sources: [] }));
  await second;
  expect(await stopRun()).toMatchObject({ ok: false });
  expect(stop).toHaveBeenCalledTimes(2);
  expect(store.get().threads[key][1]).toMatchObject({ state: 'done', text: 'partial answer' });
});

it('does not revive a duplicate Retry issued while an answer was pending', async () => {
  const pendingAnswer = gate<Awaited<ReturnType<AiService['answer']>>>();
  const answer = vi.fn<AiService['answer']>()
    .mockReturnValueOnce(pendingAnswer.promise).mockResolvedValue(ok({ text: 'unexpected', sources: [] }));
  const store = await restoreAnswer({ answer });
  store.services.docs.unsendable = async () => ok([]);
  const retry = () => retryConversation(store, convKey(scope), messageId);
  const first = retry();
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  const restoring = gate<Awaited<ReturnType<typeof store.conversationsRestored>>>();
  vi.spyOn(store, 'conversationsRestored').mockReturnValue(restoring.promise);
  const duplicate = retry();
  pendingAnswer.resolve(fail({ kind: 'failed', message: 'interrupted' }));
  await first;
  restoring.resolve(ok(undefined));
  expect(await duplicate).toMatchObject({ ok: false });
  expect(answer).toHaveBeenCalledTimes(1);
  expect(store.get().threads[key][1].state).toBe('failed');
});

it('releases a failed Stop during sign-out and refuses Stop from a retired session', async () => {
  const pendingAnswer = gate<Awaited<ReturnType<AiService['answer']>>>();
  const pendingStop = gate<Awaited<ReturnType<NonNullable<AiService['stop']>>>>();
  const answer = vi.fn<AiService['answer']>().mockReturnValue(pendingAnswer.promise);
  const stop = vi.fn<NonNullable<AiService['stop']>>()
    .mockReturnValueOnce(pendingStop.promise).mockResolvedValue(ok(true));
  const store = await restoreAnswer({ answer, stop });
  store.services.docs.unsendable = async () => ok([]);
  const input = { scope, messageId };
  let retired = false;
  const retry = retryConversation(store, convKey(scope), input.messageId, () => !retired);
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  const stopRun = () => stopConversation(store, convKey(scope), messageId, () => !retired);
  const stopping = stopRun();
  const signedOut = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in');
  pendingStop.resolve(ok(false));
  await stopping;
  signedOut.mockRestore();
  retired = true;
  expect(await stopRun()).toMatchObject({ ok: false });
  expect(stop).toHaveBeenCalledTimes(1);
  // A retired window stays retired; a window opened afterwards owns a session of its own.
  expect(await stopConversation(store, convKey(scope), messageId)).toMatchObject({ ok: true });
  expect(stop).toHaveBeenCalledTimes(2);
  pendingAnswer.resolve(ok({ text: 'partial answer', sources: [] }));
  await retry;
});

it('applies a finished answer when the pending message has been recreated with the same ID', async () => {
  const started = gate<void>();
  const release = gate<void>();
  const { store } = make({ ai: { answer: async () => {
    started.resolve();
    await release.promise;
    return ok({ text: 'Finished answer', sources: [], model: 'standard' });
  } } });
  await store.boot();
  const scope: Scope = { kind: 'all', conv: 'recreated' };
  const key = convKey(scope);
  const running = ask(store, scope, 'Please check the terms');
  await started.promise;
  const [question, reply] = store.get().threads[key];
  store.setThread(key, [question, { ...reply }]);

  release.resolve();
  await running;

  expect(store.get().threads[key]).toEqual([
    question, { ...reply, state: 'done', text: 'Finished answer', sources: [], model: 'standard' },
  ]);
});
