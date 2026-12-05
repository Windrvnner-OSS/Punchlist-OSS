// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { gate } from '../fixtures/gate';
import { MemoryLocal } from '../../src/adapters/local';
import {
  ask, convKey, submitConversation,
} from '../../src/app/conversations';
import { initializeKeptText, renameKept, saveKeptDrafts } from '../../src/app/keptText';
import type { Message } from '../../src/app/state';
import { fail, ok } from '../../src/domain/result';
import { KEPT_TEXT_KEY, type ConversationStore } from '../../src/ports';
import { answer, id, instructions, sources, start } from './conversationSendingKit';

const composerStorage = new MemoryLocal();
const restoredScope = { kind: 'all', conv: 'crestored' } as const;
const restoredText = 'Where is the credit agreement?';
composerStorage.write(KEPT_TEXT_KEY, { composer: [[convKey(restoredScope), restoredText]] });
initializeKeptText(composerStorage);
afterEach(saveKeptDrafts);

it('refuses composer-free chat if sign-in is lost while validating its attachments', async () => {
  let enter!: () => void;
  const checking = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { store, scope, asked } = await start({
    async unsendable() {
      enter();
      await held;
      return ok([]);
    },
  });
  try {
    const sending = submitConversation(store, { scope, text: instructions[10], attachments: sources });
    await checking;
    vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to send a question');
    release();
    expect(await sending).toMatchObject({ ok: false, error: { reason: 'signedOut' } });
    expect(asked).not.toHaveBeenCalled();
    expect(store.get().threads[convKey(scope)]).toBeUndefined();
  } finally {
    release();
    await store.quiesce();
  }
});

it('keeps a previously refused answer when the next question is accepted', async () => {
  const { store, scope, asked } = await start();
  const key = convKey(scope);
  const write = store.services.local.write.bind(store.services.local);
  vi.spyOn(store.services.local, 'write').mockImplementation((name, value) => {
    const replies = (value as Record<string, Message[]> | undefined)?.[key];
    if (name === 'threads' && replies?.length === 2 && replies[1].state === 'done') {
      return fail({ kind: 'storageFull', message: 'Fixture disk is full' });
    }
    return write(name, value);
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  try {
    await ask(store, scope, instructions[10]);
    const firstAnswer = store.get().threads[key][1];
    expect(firstAnswer).toMatchObject({ state: 'done', text: answer.text });
    const kept = () => store.services.local.read('threads') as Record<string, Message[]>;
    expect(kept()[key][1].state).toBe('pending');
    asked.mockImplementationOnce(async () => {
      await held;
      return ok({ text: 'The next reply.', sources });
    });
    expect(await submitConversation(store, { scope, text: instructions[11] })).toMatchObject({ ok: true });
    expect(kept()[key][1]).toEqual(firstAnswer);
  } finally {
    release();
    await store.quiesce();
  }
});

it('keeps an accepted question retryable when sign-in is lost during its local save', async () => {
  let entered!: () => void;
  const saving = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const conversations: Pick<ConversationStore, 'load' | 'save'> = {
    load: async () => ok({}),
    save: async () => {
      entered();
      await held;
      return ok(undefined);
    },
  };
  const { store, scope, asked } = await start({}, conversations);
  try {
    const sending = submitConversation(store, { scope, text: instructions[28] });
    await saving;
    vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to send a question');
    release();
    const result = await sending;
    expect(result).toMatchObject({ ok: true, value: { key: convKey(scope) } });
    expect(store.get().threads[convKey(scope)]).toMatchObject([
      { role: 'me', state: 'done', text: instructions[28] },
      { role: 'ai', state: 'failed', text: '' },
    ]);
    expect(asked).not.toHaveBeenCalled();
  } finally {
    release();
    await store.quiesce();
  }
});

async function replaceSignedInPerson(
  store: Awaited<ReturnType<typeof start>>['store'], name = 'replacement.account',
) {
  const session = store.services.session;
  const original = await session.load();
  if (!original.ok) throw new Error(original.error.message);
  vi.spyOn(session, 'load').mockResolvedValue(ok({
    ...original.value, user: { ...original.value.user, name },
  }));
  await store['reloadSession']();
}

it('refuses a queued question submitted under the previous signed-in identity', async () => {
  const saving = gate<void>();
  const held = gate<void>();
  const save = vi.fn<ConversationStore['save']>().mockImplementationOnce(async () => {
    saving.resolve();
    await held.promise;
    return ok(undefined);
  }).mockResolvedValue(ok(undefined));
  let originalAccount = true;
  const { store, scope, asked } = await start({}, {
    load: async () => ok(originalAccount ? { [convKey(restoredScope)]: [
      { id: 'previous', at: answer.at, role: 'me', state: 'done', text: instructions[27] }, answer,
    ] } : {}),
    save,
  });
  try {
    const first = submitConversation(store, { scope, text: instructions[28] });
    await saving.promise;
    const second = submitConversation(store, { scope, text: instructions[29] });
    originalAccount = false;
    await replaceSignedInPerson(store);
    held.resolve();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: false, error: { reason: 'signedOut' } });
    expect(save).toHaveBeenCalledOnce();
    expect(asked).not.toHaveBeenCalled();
    expect(store.get().threads[convKey(restoredScope)]).toBeUndefined();
  } finally {
    held.resolve();
    await store.quiesce();
  }
});

it('continues saved and queued questions after the signed-in name changes spelling', async () => {
  const saving = gate<void>();
  const held = gate<void>();
  const save = vi.fn<ConversationStore['save']>().mockImplementationOnce(async () => {
    saving.resolve();
    await held.promise;
    return ok(undefined);
  }).mockResolvedValue(ok(undefined));
  const { store, scope } = await start({}, { load: async () => ok({}), save });
  try {
    const first = submitConversation(store, { scope, text: instructions[28] });
    await saving.promise;
    const second = submitConversation(store, { scope, text: instructions[29] });
    await replaceSignedInPerson(store, ' JDÓE ');
    held.resolve();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    await store.quiesce();
    expect(store.get().threads[convKey(scope)]).toMatchObject([
      { role: 'me', text: instructions[28] }, { role: 'ai', text: answer.text, state: 'done' },
      { role: 'me', text: instructions[29] }, { role: 'ai', text: answer.text, state: 'done' },
    ]);
  } finally {
    held.resolve();
    await store.quiesce();
  }
});
