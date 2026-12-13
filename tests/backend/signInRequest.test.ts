import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { tokenHolder, withHostSignIn, withSignInCap } from '../../src/backend/signInToken';
import { readSignIn } from '../../src/app/actions/signIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ok } from '../../src/domain/result';
import { folder, pc, room, val } from './docsKit';
import { deferred } from '../fixtures/deferred';
import { noted } from '../../src/ports/errorNotes';

vi.setConfig(processDeadlines('testTimeout'));

function session() {
  const waiting = deferred<void>();
  const holder = tokenHolder({ waitMs: 0, token: 'initial-key' });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  const request = (peer: AbortController, refuse = true) => holder.withRequest(peer.signal, async () => {
    const credential = await holder.get();
    if (refuse) holder.refused(credential);
    return holder.get();
  }, waiting.resolve);
  return { holder, signin, request, waiting: waiting.promise };
}

it('resumes two refused callers on replacement and exposes only a waiting flag', async () => {
  const { holder, signin, request, waiting } = session();
  const first = request(new AbortController());
  const second = request(new AbortController());
  const completions = Promise.allSettled([first, second]);
  try {
    await waiting;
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

it.each(['disconnect', 'shutdown', 'sign-out'] as const)('releases a refused caller on %s', async (end) => {
  const { holder, request, waiting } = session();
  const peer = new AbortController();
  const result = expect(request(peer)).rejects.toMatchObject({ code: 'unreachable', signedOut: true });
  try {
    await waiting;
    expect(holder.waiting()).toBe(true);
  } finally {
    if (end === 'disconnect') peer.abort();
    else if (end === 'shutdown') holder.giveUp();
    else holder.clear();
    const waitingAfterClear = end === 'sign-out' && holder.waiting();
    if (waitingAfterClear) holder.giveUp();
    await result;
    expect(waitingAfterClear).toBe(false);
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
    void holder.get().then(
      () => outcome.resolve('signed in'),
      (error) => {
        noted(error, 'a sign-in that ends');
        outcome.resolve('signed out');
      },
    );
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
}, processTimeout);

it('resumes an active request when its credential expires locally', async () => {
  let now = 0;
  const holder = tokenHolder({ waitMs: 0, now: () => now });
  holder.set('first-token', { kind: 'sso', expiresAt: 1 });
  const result = holder.withRequest(new AbortController().signal, async () => {
    expect(await holder.get()).toBe('first-token');
    now = 1;
    return holder.get();
  });
  const completion = Promise.allSettled([result]);
  try {
    await expect.poll(() => holder.waiting()).toBe(true);
  } finally {
    holder.set('renewed-token');
  }
  expect(await completion).toEqual([{ status: 'fulfilled', value: 'renewed-token' }]);
});

it('notifies the waiting caller once, even if it has to wait again', async () => {
  const { holder } = session();
  let pauses = 0;
  const request = holder.withRequest(new AbortController().signal, async () => {
    for (let index = 0; index < 2; index++) {
      holder.refused(await holder.get());
      await holder.get();
    }
  }, () => { pauses++; });
  const completion = Promise.allSettled([request]);
  try {
    for (const replacement of ['second-token', 'third-token']) {
      await expect.poll(() => holder.waiting()).toBe(true);
      expect(pauses).toBe(1);
      holder.set(replacement);
    }
    expect(await completion).toEqual([{ status: 'fulfilled', value: undefined }]);
  } finally {
    holder.giveUp();
  }
});

it('notifies the waiting caller once when its wait runs in work the host owns', async () => {
  const { holder } = session();
  let pauses = 0;
  const waitAgain = async () => {
    holder.refused(await holder.get());
    await holder.get();
  };
  // #2009: a shared read runs as host-owned work, yet the caller that started it waits for it and needs the notice
  const request = holder.withRequest(new AbortController().signal, async () => {
    await withHostSignIn(new AbortController().signal, waitAgain);
    await waitAgain();
  }, () => { pauses++; });
  const completion = Promise.allSettled([request]);
  try {
    for (const replacement of ['second-token', 'third-token']) {
      await expect.poll(() => holder.waiting()).toBe(true);
      expect(pauses).toBe(1);
      holder.set(replacement);
    }
    expect(await completion).toEqual([{ status: 'fulfilled', value: undefined }]);
  } finally {
    holder.giveUp();
  }
});

it('recovers multiple admitted requests even if a background call dropped the expired token first', async () => {
  let now = 0;
  const holder = tokenHolder({
    waitMs: 0, now: () => now, token: 'initial-token', details: { kind: 'sso', expiresAt: 1 },
  });
  const expired = deferred<void>();
  let waiting = 0;
  const request = () => holder.withRequest(new AbortController().signal, async () => {
    await expired.promise;
    return holder.get();
  }, () => {
    waiting++;
  });
  const completion = Promise.allSettled([request(), request()]);
  try {
    now = 1;
    await expect(holder.get()).rejects.toMatchObject({ signedOut: true });
    expired.resolve();
    await expect.poll(() => waiting).toBe(2);
  } finally {
    holder.set('replacement-token');
  }
  expect(await completion).toEqual([
    { status: 'fulfilled', value: 'replacement-token' },
    { status: 'fulfilled', value: 'replacement-token' },
  ]);
});

it('lets a request admitted signed in wait when another call refuses the shared token first', async () => {
  const { holder, signin } = session();
  const gate = deferred<void>();
  const admitted = holder.withRequest(new AbortController().signal, async () => {
    await gate.promise;
    return holder.get();
  });
  holder.refused('initial-key');
  gate.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(holder.waiting()).toBe(true);
  await signin.paste('replacement-key');
  expect(await admitted).toBe('replacement-key');
});

it('lets a request that arrives after the access token ran out wait for its renewal', async () => {
  let clock = 0;
  const holder = tokenHolder({ waitMs: 0, now: () => clock });
  holder.set('first', { kind: 'sso', expiresAt: 1000 });
  holder.expectRenewal(true);
  clock = 2000;
  const arrived = holder.withRequest(new AbortController().signal, () => holder.get());
  await Promise.resolve();
  await Promise.resolve();
  expect(holder.waiting()).toBe(true);
  holder.set('second', { kind: 'sso', expiresAt: 9000 });
  await expect(arrived).resolves.toBe('second');
  // a request that arrives while the first one is still waiting joins the same wait
  clock = 10000;
  const first = holder.withRequest(new AbortController().signal, () => holder.get());
  const second = holder.withRequest(new AbortController().signal, () => holder.get());
  await Promise.resolve();
  await Promise.resolve();
  holder.set('third', { kind: 'sso', expiresAt: 20000 });
  await expect(Promise.all([first, second])).resolves.toEqual(['third', 'third']);
});

it('fails a request at once after the token ran out when no renewal is expected', async () => {
  let clock = 0;
  const holder = tokenHolder({ waitMs: 0, now: () => clock });
  holder.set('first', { kind: 'sso', expiresAt: 1000 });
  clock = 2000;
  await expect(holder.withRequest(new AbortController().signal, () => holder.get()))
    .rejects.toMatchObject({ signedOut: true });
});

it('still counts as signed in, and keeps its revision, while its access token is renewed', async () => {
  let clock = 0;
  const holder = tokenHolder({ waitMs: 0, now: () => clock });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  holder.set('first', { kind: 'sso', expiresAt: 1000 });
  holder.expectRenewal(true);
  const before = holder.revision();
  clock = 2000;
  expect(holder.signedIn()).toBe(false);
  expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: true } });
  // a renewal of the same sign-in is not a new sign-in: the revision stays, so the session is not loaded again
  holder.set('second', { kind: 'sso', expiresAt: 9000, renewed: true });
  expect(holder.revision()).toBe(before);
  expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: true } });
  holder.set('third', { kind: 'sso', expiresAt: 20000 });
  expect(holder.revision()).toBe(before + 1);
});

it('lets a request wait for the first renewal of a sign-in saved on this PC', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  holder.expectRenewal(true);
  expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: true } });
  const arrived = holder.withRequest(new AbortController().signal, () => holder.get());
  await Promise.resolve();
  await Promise.resolve();
  expect(holder.waiting()).toBe(true);
  holder.set('renewed', { kind: 'sso', expiresAt: Date.now() + 60_000, renewed: true });
  await expect(arrived).resolves.toBe('renewed');
  holder.expectRenewal(false);
  expect(await readSignIn(signin)).toMatchObject({ value: { signedIn: true } });
});
