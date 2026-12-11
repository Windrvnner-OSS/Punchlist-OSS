import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { expect, test, vi } from 'vitest';
import { hostSignIn } from '../../src/host/hostSignIn';
import { tokenHolder } from '../../src/backend/signInToken';
import { deferred } from '../fixtures/deferred';
import { CreateFinding, DeleteFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversationScope';
import type { Message } from '../../src/app/state';
import { queueConversation } from '../../src/app/conversationIntake';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

vi.setConfig(processDeadlines('testTimeout'));

test('lists and reads saved conversations through the host catalog, including after restart', async () => {
  const sources = [{ doc: 'Lease.pdf', docId: 'lease', loc: 'p. 2', quote: 'The lease term is ten years.' }];
  const { store, kv, local } = make({ ai: { answer: async () => ok({ text: 'Ten years.', sources }) } });
  const dealId = await deal(store);
  for (const [conv, text] of [['c0001', 'Check the loan'], ['c0002', 'Check the lease']]) {
    const accepted = await queueConversation(store, { scope: { kind: 'deal', dealId, conv }, text }, true);
    if (!accepted.ok) throw chained(accepted.error.message, accepted.error);
    await accepted.value.done;
  }
  const session = createCatalogSession(store);
  expect(await session.dispatch({ name: 'Chats', input: { deal: dealId, text: 'leas' } })).toMatchObject({
    ok: true, value: { data: { items: [{ number: 2, title: 'Check the lease' }] } },
  });
  const request = { name: 'Chats', input: { deal: dealId, chat: '2' } };
  const transcript = await session.dispatch(request);
  expect(transcript).toMatchObject({ ok: true, value: { data: {
    number: 2, messages: [{ role: 'me', text: 'Check the lease' }, { role: 'ai', state: 'done', sources }],
  } } });
  expect(await session.dispatch({ name: 'Chats', input: { allDeals: true } })).toMatchObject({
    ok: true, value: { data: { items: [{ dealId }, { dealId }] } },
  });
  expect(await session.dispatch({ name: 'Chats', input: { chat: 'missing' } })).toMatchObject({
    ok: false, error: { kind: 'notFound', message: expect.stringContaining('chats') },
  });
  const again = make({ kv, local });
  await again.store.boot();
  const restarted = createCatalogSession(again.store);
  expect(await restarted.dispatch(request)).toEqual(transcript);
});

test('shows the live research of an answer started by another host session', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const live = { steps: [{ kind: 'search' as const, text: 'Searching the lease', result: '', done: false }], ms: 20 };
  const finished = { steps: [{ ...live.steps[0], done: true }], ms: 40 };
  const { store } = make({ ai: {
    answer: async () => {
      await held;
      return ok({ text: 'Ten years.', sources: [], research: finished });
    },
    research: async () => ok(live),
  } });
  await store.boot();
  const writer = createCatalogSession(store);
  const reader = createCatalogSession(store);
  const request = { name: 'Chats', input: { chat: '1' } };
  try {
    expect(await writer.dispatch({
      name: 'Chat', input: { allDeals: true, message: 'Read the lease.', wait: false },
    })).toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      expect(await reader.dispatch(request)).toMatchObject({
        ok: true, value: { data: { messages: [{ role: 'me' }, { state: 'answering', research: live }] } },
      });
    }, { timeout: 2_000 });
    release();
    await vi.waitFor(async () => {
      expect(await reader.dispatch(request)).toMatchObject({
        ok: true, value: { data: { messages: [{ role: 'me' }, { state: 'done', research: finished }] } },
      });
    });
  } finally {
    release();
    await store.quiesce();
  }
});


test('names a pending reply that waits for sign-in', async () => {
  const holder = tokenHolder({ token: 'initial-key' });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  const entered = deferred<void>();
  const release = deferred<void>();
  const { store } = make({
    signin,
    ai: { answer: async ({ message }) => {
      if (message === 'Read the lease.') {
        entered.resolve();
        await release.promise;
      }
      return ok({ text: `Response to: ${message}`, sources: [] });
    } },
  });
  await store.boot();
  await store.settleSignIn();
  const scope = { kind: 'all' as const };
  const history = resultValue(await queueConversation(store, { scope, text: 'Read the permit.' }, true));
  resultValue(await history.done);
  const session = createCatalogSession(store);
  const read = async () => {
    const active = resultValue(await session.dispatch({ name: 'Chats', input: { chat: 'all' } }));
    expect(active.kind).toBe('action');
    const { data } = active as { data: { messages: { role: string; state: string; waitingForSignIn?: boolean }[] } };
    return data.messages;
  };
  const queued = resultValue(await queueConversation(store, { scope, text: 'Read the lease.' }, true));
  try {
    await entered.promise;
    const before = await read();
    expect(before.map(({ waitingForSignIn }) => waitingForSignIn)).toEqual(Array(4).fill(undefined));
    holder.refused('initial-key');
    await store.settleSignIn();
    const waiting = await read();
    expect(waiting.map(({ waitingForSignIn }) => waitingForSignIn)).toEqual([undefined, undefined, undefined, true]);
    expect(waiting[3]).toMatchObject({ role: 'ai', state: 'answering' });
    resultValue(await signin.paste('replacement-key'));
    await store.settleSignIn();
    release.resolve();
    resultValue(await queued.done);
    const done = await read();
    expect(done.map(({ waitingForSignIn }) => waitingForSignIn)).toEqual(Array(4).fill(undefined));
    expect(done[3]).toMatchObject({ role: 'ai', state: 'done', text: 'Response to: Read the lease.' });
  } finally {
    release.resolve();
    await queued.done;
    session.dispose();
    signin.close();
    await store.quiesce();
  }
});

test('saves the question and its pending reply together before answering', async () => {
  const { store } = make();
  await store.boot();
  const save = vi.spyOn(store, 'saveConversationIntake');
  const accepted = await queueConversation(store, { scope: { kind: 'all' }, text: 'Read the lease.' }, true);
  expectOk(accepted);
  expect(save).toHaveBeenCalledTimes(1);
  const [, messages] = save.mock.calls[0];
  expect(messages).toMatchObject([
    { role: 'me', text: 'Read the lease.' },
    { role: 'ai', state: 'pending', replyTo: messages[0].id },
  ]);
  await store.quiesce();
});

test("says which sent files can be added to the finding's sources", async () => {
  const { store } = make();
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Lease concern', workstream: 'Legal' }));
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What does the lease say?' }));
  const [findingId] = Object.keys(store.get().findings);
  const [questionId] = Object.keys(store.get().questions);
  const finding = convKey({ kind: 'finding', dealId, findingId });
  const onDeal = convKey({ kind: 'deal', dealId });
  const onQuestion = convKey({ kind: 'question', dealId, questionId });
  const lease = { doc: 'Lease.pdf', docId: 'lease' };
  const amendment = { doc: 'Amendment.pdf', docId: 'amendment' };
  const sent: Message = {
    id: 'sent', role: 'me', at: '2026-11-01T00:00:00Z', text: 'Read these files.', state: 'done',
    attached: [lease, amendment],
  };
  for (const key of [finding, onDeal, onQuestion]) store.setThread(key, [sent]);
  const session = createCatalogSession(store);
  const addSources = async (file: typeof lease) => resultValue(await session.dispatch({
    name: 'AttachDocumentToFinding', input: { dealId, findingId, ...file },
  }));
  const read = (chat: string) => session.dispatch({ name: 'Chats', input: { deal: dealId, chat } });
  const withFiles = (...attached: unknown[]) => ({ ok: true, value: { data: { messages: [{ attached }] } } });
  try {
    await addSources(lease);
    expect(await read(finding)).toMatchObject(withFiles(
      { ...lease, canAddToSources: false }, { ...amendment, canAddToSources: true },
    ));
    // a recovered chat of another deal can name this finding's id; the finding is not that deal's, so nothing is offered
    const otherDealId = await deal(store, 'Other');
    const foreign = convKey({ kind: 'finding', dealId: otherDealId, findingId });
    store.setThread(foreign, [sent]);
    const foreignRead = await session.dispatch({ name: 'Chats', input: { deal: otherDealId, chat: foreign } });
    expect(foreignRead).toMatchObject(withFiles(
      { ...lease, canAddToSources: false }, { ...amendment, canAddToSources: false },
    ));
    for (const key of [onDeal, onQuestion]) {
      expect(await read(key)).toMatchObject({ ok: true, value: { data: { messages: [{ attached: [
        expect.not.objectContaining({ canAddToSources: expect.anything() }),
        expect.not.objectContaining({ canAddToSources: expect.anything() }),
      ] }] } } });
    }
    const added = await addSources(amendment);
    expect(await read(finding)).toMatchObject(withFiles(
      { ...lease, canAddToSources: false }, { ...amendment, canAddToSources: false },
    ));
    if (added.kind !== 'command') throw new Error('Expected a source write');
    resultValue(await store.undo(added.opId));
    expect(await read(finding)).toMatchObject(withFiles(
      { ...lease, canAddToSources: false }, { ...amendment, canAddToSources: true },
    ));
    resultValue(await store.dispatch(DeleteFinding, { dealId, findingId }));
    expect(await read(finding)).toMatchObject(withFiles(
      { ...lease, canAddToSources: false }, { ...amendment, canAddToSources: false },
    ));
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
