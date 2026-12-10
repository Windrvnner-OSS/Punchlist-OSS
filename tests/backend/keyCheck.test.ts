// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { checkKey, validateKey } from '../../src/backend/keyCheck';
import { tokenHolder } from '../../src/backend/signInToken';
import { hostModel } from '../../src/host/hostModel';

const canary = 'sk-test-CANARY';

it.each(['ok', 'refused', 'unreachable', 'unchecked'] as const)('classifies a probe as %s', async (result) => {
  let usedCandidate = false;
  expect(await checkKey(canary, (token) => ({
    async checkSignIn() {
      const key = await token.get();
      usedCandidate = key === canary;
      if (result === 'refused') {
        token.refused(key);
        await token.get();
      }
      if (result === 'unreachable') throw Object.assign(new Error('offline'), { code: result });
      if (result === 'unchecked') throw new Error('unexpected reply');
    },
  }))).toBe(result);
  expect(usedCandidate).toBe(true);
});

it('refuses a signed-out model call without a timer and answers after sign-in', async () => {
  vi.useFakeTimers();
  try {
    const holder = tokenHolder({ waitMs: 0 });
    const service = hostModel(holder);
    const input = { model: 'standard', prompt: 'Hello' };
    const reply = service.complete(input);
    expect(vi.getTimerCount()).toBe(0);
    await expect(reply).rejects.toMatchObject({ signedOut: true });
    holder.set(canary);
    await expect(service.complete(input)).resolves.toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('refuses a conversation while signed out before looking up its ID', async () => {
  const service = hostModel(tokenHolder({ waitMs: 0 }));
  const input = { model: 'standard', prompt: 'Hello', conversation: 'missing' };
  await expect(service.converse(input)).rejects.toMatchObject({ signedOut: true });
});

it('does not create a conversation while signed out', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const service = hostModel(holder);
  const input = { model: 'standard', prompt: 'Hello' };
  await expect(service.converse(input)).rejects.toMatchObject({ signedOut: true });
  holder.set(canary);
  await expect(service.converse(input)).resolves.toMatchObject({ conversation: 'conv_1' });
});

it('keeps what the check said as the failure’s cause, without the key', async () => {
  const probe = () => ({
    async checkSignIn() {
      throw new Error(`Incorrect API key provided: ${canary}`);
    },
  });
  const result = await validateKey(canary, probe);
  expect(result).toMatchObject({ ok: false, error: { kind: 'unreachable', reason: 'keyUnchecked' } });
  const cause = (result as { error: { cause?: string } }).error.cause;
  expect(cause).toBe('Incorrect API key provided: ***');
});

it('keeps probe diagnostics without returning the key in validation fields', async () => {
  const key = 'fixture-key-2039';
  const result = await validateKey(key, () => ({
    async checkSignIn() {
      throw Object.assign(new Error('Spend cap reached'), {
        code: 'unreachable', reason: 'quota', requestId: 'probe-2039', fields: { credential: key },
      });
    },
  }));
  expect(result).toMatchObject({
    ok: false, error: { requestId: 'probe-2039', fields: { credential: '***' } },
  });
  expect(JSON.stringify(result)).not.toContain(key);
});
