// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { convKey } from '../../src/app/conversations';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { localConversations } from '../../src/app/threads';
import { ok, resultValue } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { deal, make } from './importKit';

const messages: Message[] = [
  { id: 'prompt', role: 'me', state: 'done', text: 'Was it signed?', at: '2026-11-01T00:00:00Z' },
  { id: 'answer', role: 'ai', state: 'done', text: 'It was signed.', at: '2026-11-01T00:00:01Z' },
];

async function signInAs(store: Store, name: string) {
  const session = resultValue(await store.services.session.load());
  const load = vi.spyOn(store.services.session, 'load')
    .mockResolvedValueOnce(ok({ ...session, user: { ...session.user, name } }));
  try {
    await store['reloadSession']();
  } finally {
    load.mockRestore();
  }
  expect(store.get().user?.name).toBe(name);
}

async function bootAsAnn(store: Store) {
  await store.boot();
  await signInAs(store, 'Ann');
  resultValue(await store.conversationsRestored());
}

it('keeps the conversation when Ann signs in as ann and clears it for Anna', async () => {
  const { store } = make();
  await bootAsAnn(store);
  const key = convKey({ kind: 'all', conv: 'case' });
  store.setThread(key, messages);

  await signInAs(store, 'ann');
  expect(store.get().threads[key]).toEqual(messages);

  await signInAs(store, 'Anna');
  expect(store.get().threads[key]).toBeUndefined();
});

it('publishes saved history if the sign-in changes only in case during the read', async () => {
  const { store: source } = make();
  const port = localConversations(source.services.local);
  const originalLoad = port.load;
  const store = new Store({ ...source.services, conversations: port });
  await bootAsAnn(store);
  const key = convKey({ kind: 'all', conv: 'case' });
  resultValue(await port.save(key, messages));
  const started = deferred<void>();
  const resume = deferred<void>();
  vi.spyOn(port, 'load').mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return originalLoad();
  });

  const loading = store.loadConversations();
  expect(await Promise.race([started.promise, loading])).toBeUndefined();
  await signInAs(store, 'ann');
  resume.resolve();

  await expect(loading).resolves.toEqual(ok(undefined));
  expect(store.get().threads[key]).toEqual(messages);
});

it('saves an in-flight suggestion check when Ann signs in as ann', async () => {
  const { store } = make();
  const dealId = await deal(store);
  await signInAs(store, 'Ann');
  resultValue(await store.conversationsRestored());
  const text = 'Was the agreement signed?';
  resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
  const [questionId] = Object.keys(store.get().questions);
  const conversation = convKey({ kind: 'deal', dealId });
  store.setThread(conversation, messages);
  const verdict = { verdict: 'yes', why: 'It states that it was signed.' } as const;
  const started = deferred<void>();
  const resume = deferred<void>();
  vi.spyOn(store.services.ai, 'addresses').mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return ok(verdict);
  });

  const peer = createCatalogSession(store, { kind: 'outside' });
  try {
    const check = peer.dispatch({
      name: 'CheckSuggestion', input: { conversation, answerId: 'answer', questionId },
    });
    expect(await Promise.race([started.promise, check])).toBeUndefined();
    await signInAs(store, 'ann');
    resume.resolve();
    await expect(check).resolves.toEqual(ok({ kind: 'action', data: verdict }));
    const saved = resultValue(await localConversations(store.services.local).loadSuggested());
    expect(saved[conversation]).toMatchObject([{ answer: 'answer', question: questionId, verdict }]);
  } finally {
    peer.dispose();
  }
});

it('runs a draft batch approved after Ann signs in as ann', async () => {
  const { store } = make();
  const dealId = await deal(store);
  await signInAs(store, 'Ann');
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Was the agreement signed?' }));
  const [questionId] = Object.keys(store.get().questions);
  vi.spyOn(store.services.ai, 'draft').mockResolvedValueOnce(ok({ status: 'found', text: 'Signed.', sources: [] }));
  const peer = createCatalogSession(store, { kind: 'outside' });
  try {
    const preview = resultValue(await peer.dispatch({ name: 'DraftAll', input: { dealId } }));
    if (preview.kind !== 'confirmation') throw new Error('Expected draft batch confirmation');
    await signInAs(store, 'ann');
    await expect(peer.confirm(preview.receipt, { kind: 'approve' }))
      .resolves.toEqual(ok({ kind: 'action', data: [{ questionId, outcome: 'drafted' }] }));
    expect(store.get().questions[questionId].draft?.text).toBe('Signed.');
  } finally {
    peer.dispose();
  }
});
