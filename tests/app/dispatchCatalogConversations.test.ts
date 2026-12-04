import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { make } from './conversationsKit';

const desktop = { kind: 'desktop' } as const;

test.each(['RetryConversation', 'StopConversation'])(
  '%s is private to the window and validates its input',
  async (name) => {
    const { store } = make();
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const hosted = [createCatalogSession(store, desktop), createCatalogSession(store, { kind: 'outside' })];
    const request = { name, input: { scope: { kind: 'all' }, messageId: 'answer' } };
    for (const session of [window, ...hosted]) {
      expect(session.describe().map((entry) => entry.name)).not.toContain(name);
    }
    for (const session of hosted) {
      const result = await session.dispatch(request);
      expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }
    for (const input of [
      { scope: { kind: 'all', dealId: 'extra' }, messageId: 'answer' },
      { scope: { kind: 'deal', dealId: '' }, messageId: 'answer' },
      { scope: { kind: 'finding', dealId: 'deal' }, messageId: 'answer' },
      { scope: { kind: 'all' }, messageId: '' },
      { ...request.input, actor: 'extra' },
    ]) {
      expect(await window.dispatch({ name, input })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
  },
);

test.each([
  { name: 'SubmitConversation', input: { scope: { kind: 'all' }, launchSlot: 12 } },
  { name: 'AttachConversationFiles', input: { scope: { kind: 'all' }, files: ['path.pdf'] } },
])('$name is window-only and validates its input', async (request) => {
  const { store } = make();
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  for (const context of [desktop, { kind: 'outside' } as const]) {
    const session = createCatalogSession(store, context);
    expect(session.describe().map(({ name }) => name)).not.toContain(request.name);
    expect(await session.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  }
  expect(window.describe().map(({ name }) => name)).not.toContain(request.name);
  expect(await window.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('hosted Ask returns the answer without creating a conversation turn', async () => {
  const reply = { text: 'The model reply.', sources: [] };
  const answer = vi.fn().mockResolvedValue(ok(reply));
  const { store } = make({ ai: { answer } });
  await store.boot();
  const session = createCatalogSession(store, desktop);
  const before = store.get().threads;
  expect(await session.dispatch({ name: 'Ask', input: { message: 'Read the terms.' } }))
    .toEqual(ok({ kind: 'action', data: reply }));
  expect(answer).toHaveBeenCalledOnce();
  expect(store.get().threads).toBe(before);
});
