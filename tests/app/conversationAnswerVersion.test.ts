// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { convKey } from '../../src/app/conversationScope';
import { queueConversation } from '../../src/app/conversationIntake';
import { conversationLog } from '../../src/backend/conversationLog';
import { sealConversation } from '../../src/backend/conversationSave';
import { publishedName } from '../../src/backend/sealedSave';
import { ok, resultValue } from '../../src/domain/result';
import { fixture } from '../backend/sharedFolderAdapterKit';
import { gate } from '../fixtures/gate';
import { runNoticeAction } from './runNoticeAction';
import { make } from './conversationsKit';

const scope = { kind: 'all', conv: 'cversion' } as const;
const key = convKey(scope);

async function replying(refuseShared = false) {
  const { folder, privateFolder, shared } = fixture();
  const refusal = refuseShared ? vi.spyOn(folder, 'publishExclusiveBytes').mockImplementation(() => {
    throw Object.assign(new Error('Shared folder full'), { code: 'ENOSPC' });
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
