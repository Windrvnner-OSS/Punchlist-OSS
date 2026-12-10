// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { validateKey } from '../../src/backend/keyCheck';
import { tokenHolder } from '../../src/backend/signInToken';
import { singleLineDisplayText } from '../../src/domain/displayText';
import { resultValue } from '../../src/domain/result';
import { hostModel } from '../../src/host/hostModel';
import { hostSignIn } from '../../src/host/hostSignIn';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { setup } from '../cli/runnerHarness';
import { fixture } from './hostLifecycleHarness';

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

it('offers no SSO when no browser sign-in is configured', async () => {
  const { signin } = session();
  expect(resultValue(await signin.status()).sso).toBe(false);
  expect(await signin.signIn()).toEqual({
    ok: false,
    error: { kind: 'rejected', reason: 'unavailable', message: 'Single sign-on is not configured for this host.' },
  });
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
}, processTimeout);

it.each([
  ['text', canary],
  ['json', canary],
  ['json', 'kind'],
])('preserves redacted refusal fields in CLI %s (%#)', async (format, secret) => {
  const message = 'north (fixture-model): refused\n原文 ***';
  const cause = 'request ID fixture-42\nprovider detail ***';
  const { go, out, err } = setup({
    stdin: `${secret}\n`,
    reply({ input }) {
      if (!input || typeof input !== 'object' || !('key' in input)) return undefined;
      return {
        ok: false,
        error: {
          kind: 'unreachable', reason: 'keyUnchecked',
          message: message.replace('***', secret), cause: cause.replace('***', secret),
        },
      };
    },
  });
  expect(await go('login', '--format', format)).toBe(1);
  const written = [...out, ...err].join('');
  expect(written).not.toContain(secret);
  if (format === 'json') {
    expect(JSON.parse(out.join('')).error).toMatchObject({
      code: 'unreachable', reason: 'keyUnchecked', message, cause,
    });
  } else {
    expect(written).toContain(singleLineDisplayText(message));
    expect(written).toContain(singleLineDisplayText(`Cause: ${cause}`));
  }
});
