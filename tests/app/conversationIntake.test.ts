// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { gate } from '../fixtures/gate';
import { MemoryLocal } from '../../src/adapters/local';
import {
  ask, composerScope, composerText, convKey, setComposerText, submitConversation,
} from '../../src/app/conversations';
import { sendTyped } from '../../src/app/windowComposerSend';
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

it('preserves the first edit to restored composer text while its submission is being kept', async () => {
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
  const { store, navigate } = await start({}, conversations);
  const key = convKey(restoredScope);
  try {
    expect(composerText(key)).toBe(restoredText);
    const sending = sendTyped(store, restoredScope, { navigate });
    await saving;
    const newer = 'What are the payment terms?';
    setComposerText(key, newer);
    release();
    await sending;
    expect(composerText(key)).toBe(newer);
  } finally {
    release();
    await store.quiesce();
  }
});

it('keeps the composer and makes no Ask call when local conversation intake is refused', async () => {
  const { store, scope, navigate, asked } = await start();
  const key = convKey(scope);
  const write = store.services.local.write.bind(store.services.local);
  vi.spyOn(store.services.local, 'write').mockImplementation((name, value) =>
    name === 'threads' ? fail({ kind: 'storageFull', message: 'Fixture disk is full' }) : write(name, value));
  setComposerText(key, instructions[10]);
  await sendTyped(store, scope, { navigate });
  expect(composerText(key)).toBe(instructions[10]);
  expect(asked).not.toHaveBeenCalled();
  expect(store.get().threads[key]).toBeUndefined();
});

it('accepts a locally kept question and preserves composer edits made while its save was pending', async () => {
  let entered!: () => void;
  const saving = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const conversations: Pick<ConversationStore, 'load' | 'save'> = {
    load: async () => ok({}),
    save: async (_key, messages) => {
      if (messages.at(-1)?.state === 'pending') {
        entered();
        await held;
        return { ...fail({ kind: 'unreachable', message: 'Shared folder is unavailable' }), keptLocally: true };
      }
      return ok(undefined);
    },
  };
  const { store, scope, navigate, asked } = await start({}, conversations);
  const key = convKey(scope);
  const text = instructions[24];
  try {
    setComposerText(key, text);
    const sending = sendTyped(store, scope, { navigate });
    await saving;
    expect(asked).not.toHaveBeenCalled();
    setComposerText(key, instructions[25]);
    setComposerText(key, text);
    release();
    await sending;
    expect(asked).toHaveBeenCalledOnce();
    expect(composerText(key)).toBe(text);
    expect(store.get().threads[key][0]).toMatchObject({ text, state: 'done' });
  } finally {
    release();
    await store.quiesce();
  }
});

it('preserves composer text moved to a recovered copy while chat intake is saving', async () => {
  let entered!: () => void;
  const saving = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const conversations: Pick<ConversationStore, 'load' | 'save'> = {
    load: async () => ok({}),
    save: async (_key, messages) => {
      if (messages.at(-1)?.state === 'pending') {
        entered();
        await gate;
      }
      return ok(undefined);
    },
  };
  const { store, dealId, scope, navigate } = await start({}, conversations);
  const launch = composerScope(scope, true);
  const key = convKey(launch.scope);
  const copy = id('d', 999_999);
  try {
    setComposerText(key, instructions[26]);
    const sending = sendTyped(store, launch.scope, { navigate, launchSlot: launch.launchSlot });
    await saving;
    renameKept({ [dealId]: copy });
    const copyKey = key.replace(dealId, copy);
    setComposerText(copyKey, instructions[27]);
    release();
    await sending;
    expect(composerText(copyKey)).toBe(instructions[27]);
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    release();
    await store.quiesce();
  }
});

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

it('keeps a typed question when the account changes during attachment validation', async () => {
  const checking = gate<void>();
  const held = gate<void>();
  const { store, scope, dealId, navigate, asked } = await start({
    async unsendable() {
      checking.resolve();
      await held.promise;
      return ok([]);
    },
  });
  const key = convKey(scope);
  const [source] = sources;
  store.ui({ attachments: [{ ...source, id: 'ppa', name: source.doc, dealId, conv: key, state: 'done' }] });
  setComposerText(key, instructions[23]);
  try {
    const sending = sendTyped(store, scope, { navigate });
    await checking.promise;
    await replaceSignedInPerson(store);
    held.resolve();
    await sending;
    expect(composerText(key)).toBe(instructions[23]);
    expect(store.get().ui.attachments).toHaveLength(1);
    expect(asked).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    await store.quiesce();
  }
});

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

it('keeps a follow-up in the composer until prior history can be restored', async () => {
  const key = convKey(restoredScope);
  const prior: Message[] = [
    { id: 'prior', role: 'me', text: instructions[0], at: answer.at, state: 'done' },
    answer,
  ];
  const load = vi.fn<ConversationStore['load']>()
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Fixture history is unavailable' }))
    .mockResolvedValue(ok({ [key]: prior }));
  const save = vi.fn<ConversationStore['save']>().mockResolvedValue(ok(undefined));
  const { store, navigate, asked } = await start({}, { load, save });
  try {
    setComposerText(key, instructions[30]);
    await sendTyped(store, restoredScope, { navigate });
    expect(composerText(key)).toBe(instructions[30]);
    expect(asked).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    await sendTyped(store, restoredScope, { navigate });
    expect(composerText(key)).toBe('');
    expect(asked).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][1].slice(0, prior.length)).toEqual(prior);
  } finally {
    await store.quiesce();
  }
});

it.each(['invalid scope', 'read-only'] as const)('returns silently from a send with %s', async (reason) => {
  const { store, scope, asked, navigate } = await start();
  const target = reason === 'invalid scope' ? { kind: 'deal' as const, dealId: 'missing' } : scope;
  if (reason === 'read-only') vi.spyOn(store, 'readOnly').mockReturnValue('Sign in');
  const key = convKey(target);
  setComposerText(key, 'Keep this question');
  const refused = vi.fn();
  const textChanged = vi.fn();

  await sendTyped(store, target, { navigate, refused, textChanged });

  expect(refused).not.toHaveBeenCalled();
  expect(textChanged).not.toHaveBeenCalled();
  expect(asked).not.toHaveBeenCalled();
  expect(composerText(key)).toBe('Keep this question');
});
