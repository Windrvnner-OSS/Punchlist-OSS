// @vitest-environment node
import { expect, it } from 'vitest';
import { tokenHolder, withSignInCap } from '../../src/backend/signInToken';
import { readSignIn } from '../../src/app/actions/signIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ok } from '../../src/domain/result';
import { folder, pc, room, val } from './docsKit';
import { deferred } from '../fixtures/deferred';

function session() {
  const holder = tokenHolder({ waitMs: 0, token: 'initial-key' });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  const request = (peer: AbortController, refuse = true) => holder.withRequest(peer.signal, async () => {
    const credential = await holder.get();
    if (refuse) holder.refused(credential);
    return holder.get();
  });
  return { holder, signin, request };
}

it('resumes two refused callers on replacement and exposes only a waiting flag', async () => {
  const { holder, signin, request } = session();
  const first = request(new AbortController());
  const second = request(new AbortController());
  const completions = Promise.allSettled([first, second]);
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: false, waiting: true } });
    await expect(holder.get()).rejects.toMatchObject({ signedOut: true });
    await expect(request(new AbortController(), false)).rejects.toMatchObject({ signedOut: true });
  } finally {
    await signin.paste('replacement-key');
  }
  expect(await completions).toEqual([
    { status: 'fulfilled', value: 'replacement-key' },
    { status: 'fulfilled', value: 'replacement-key' },
  ]);
  expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: true, waiting: false } });
});

it.each(['disconnect', 'shutdown'] as const)('releases a refused caller on %s', async (end) => {
  const { holder, request } = session();
  const peer = new AbortController();
  const result = expect(request(peer)).rejects.toMatchObject({ signedOut: true });
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(holder.waiting()).toBe(true);
  } finally {
    if (end === 'disconnect') peer.abort();
    else holder.giveUp();
    await result;
  }
  expect(holder.waiting()).toBe(false);
});

it('keeps the shared-check wait cap after a refusal', async () => {
  const { holder, request } = session();
  await expect(withSignInCap(1, () => request(new AbortController()))).rejects.toMatchObject({ signedOut: true });
  expect(holder.waiting()).toBe(false);
});

it('does not let background indexing wait for its caller’s replacement credential', async () => {
  const { holder } = session();
  const { root, vdr } = room();
  const outcome = deferred<string>();
  const { docs } = pc(root, 'office', undefined, { onIndexed: () => {
    void holder.get().then(() => outcome.resolve('signed in'), () => outcome.resolve('signed out'));
  } });
  try {
    await holder.withRequest(new AbortController().signal, async () => {
      holder.refused(await holder.get());
      val(await docs.index('d1', [folder(vdr)]));
      await docs.settled('d1');
      expect(holder.waiting()).toBe(false);
      expect(await outcome.promise).toBe('signed out');
    });
  } finally {
    holder.giveUp();
  }
});
