// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { validateKey } from '../../src/backend/keyCheck';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import { hostModel } from '../../src/host/hostModel';
import { hostSignIn } from '../../src/host/hostSignIn';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture } from '../desktop/hostLifecycleHarness';

const canary = 'sk-test-CANARY';

function session() {
  const holder = tokenHolder({ waitMs: 0 });
  const validate = (key: string) => validateKey(key, (token) => ({
    async checkSignIn() {
      const candidate = await token.get();
      if (candidate === `offline-${canary}`) throw Object.assign(new Error(candidate), { code: 'unreachable' });
      if (candidate !== canary) {
        token.refused(candidate);
        await token.get();
      }
    },
  }));
  return { holder, validate, signin: hostSignIn({ holder, validate }) };
}

it('pastes a key into the holder and every view of that holder sees it', async () => {
  const { holder, validate, signin } = session();
  const second = hostSignIn({ holder, validate });
  expect(resultValue(await second.status()).signedIn).toBe(false);
  expect(await signin.paste(` ${canary} `)).toEqual({ ok: true, value: undefined });
  expect(resultValue(await signin.status()).signedIn).toBe(true);
  expect(resultValue(await second.status()).signedIn).toBe(true);
  expect((await holder.get()) === canary).toBe(true);
  holder.clear();
  expect(resultValue(await second.status()).signedIn).toBe(false);
});

it.each([
  [`refused-${canary}`, 'invalid'],
  [`offline-${canary}`, 'unreachable'],
  ['', 'invalid'],
  ['   ', 'invalid'],
])('keeps the previous key when the replacement fails (%#)', async (candidate, kind) => {
  const { holder, signin } = session();
  resultValue(await signin.paste(canary));
  const result = await signin.paste(candidate);
  expect(result).toMatchObject({ ok: false, error: { kind } });
  expect(JSON.stringify(result).includes(canary)).toBe(false);
  expect((await holder.get()) === canary).toBe(true);
});

it('offers no SSO without a desktop app', async () => {
  const { signin } = session();
  expect(resultValue(await signin.status()).sso).toBe(false);
  expect(await signin.signIn()).toEqual({
    ok: false,
    error: { kind: 'rejected', reason: 'unavailable', message: 'Single sign-on needs the desktop app.' },
  });
});

it('uses the desktop service when supplied', () => {
  const { signin: desktop } = session();
  const { holder, validate } = session();
  expect(hostSignIn({ holder, validate, desktop })).toBe(desktop);
});

it('starts signed out on restart and fails model calls without waiting', async () => {
  vi.useFakeTimers();
  try {
    const first = session();
    resultValue(await first.signin.paste(canary));
    const { holder, signin } = session();
    expect(resultValue(await signin.status()).signedIn).toBe(false);
    const service = hostModel(holder);
    const reply = service.complete({ model: 'standard', prompt: 'Hello' });
    expect(vi.getTimerCount()).toBe(0);
    await expect(reply).rejects.toMatchObject({ signedOut: true });
    resultValue(await signin.paste(canary));
    await expect(service.complete({ model: 'standard', prompt: 'Hello' })).resolves.toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('exposes the same sign-in service from the active host runtime', async () => {
  const { signin } = session();
  const options = fixture();
  const host = resultValue(await startHost({ ...options, signin, storeServices: hostServices }));
  try {
    const activeSignIn = host.active()?.store.services.signin;
    if (!activeSignIn) throw new Error('The host has no sign-in service');
    expect(activeSignIn).toBe(signin);
    resultValue(await signin.paste(canary));
    expect(resultValue(await activeSignIn.status()).signedIn).toBe(true);
  } finally {
    await host.close();
  }
});
