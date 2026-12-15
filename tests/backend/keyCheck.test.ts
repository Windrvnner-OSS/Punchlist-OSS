// @vitest-environment node
import { PROVIDER } from '../../src/control';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { validateKey } from '../../src/backend/keyCheck';
import { type SignInToken, tokenHolder } from '../../src/backend/signInToken';
import { hostModel } from '../../src/host/hostModel';
import { waitForStep } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { claudeTestService } from './claudeTestService';
import { openAiService } from '../../src/backend/openai';

vi.setConfig(processDeadlines('testTimeout'));

const canary = 'sk-test-CANARY';

it.each([
  ['ok', { ok: true, value: undefined }],
  ['refused', { ok: false, error: { kind: 'invalid', cause: 'Refused key' } }],
  ['unreachable', { ok: false, error: { kind: 'unreachable', cause: 'offline' } }],
  ['unchecked', { ok: false, error: { kind: 'unreachable', reason: 'keyUnchecked', cause: 'unexpected reply' } }],
] as const)('classifies a probe as %s', async (outcome, expected) => {
  let usedCandidate = false;
  const result = await validateKey(canary, (token) => ({
    async checkSignIn() {
      const key = await token.get();
      usedCandidate = key === canary;
      if (outcome === 'refused') {
        token.refused(key);
        await token.get();
      }
      if (outcome === 'unreachable') throw Object.assign(new Error('offline'), { code: outcome });
      if (outcome === 'unchecked') throw new Error('unexpected reply');
    },
  }));
  expect(result).toMatchObject(expected);
  if (outcome === 'unreachable') expect(result).not.toHaveProperty('error.reason');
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

const modelListReplies = {
  ok: [200, 'application/json', '{"data":[],"has_more":false,"first_id":null,"last_id":null}'],
  refused: [
    401, 'application/json', '{"type":"error","error":{"type":"authentication_error","message":"invalid key"}}',
  ],
  error: [500, 'application/json', '{"type":"error","error":{"type":"api_error","message":"internal"}}'],
  html: [403, 'text/html', '<html>Sign in to the proxy</html>'],
} as const;

const serverBody = modelListReplies.error[2];
const proxyBody = modelListReplies.html[2];
const refusedCause = `401 ${modelListReplies.refused[2]}: Refused key`;
const serverCause = `${PROVIDER} said 500: 500 ${serverBody}: 500 ${serverBody}`;
const proxyCause = `${PROVIDER} said 403: 403 ${proxyBody}: 403 ${proxyBody}`;

const modelListCases = [
  ['ok', { ok: true, value: undefined }],
  ['refused', { ok: false, error: { kind: 'invalid', cause: refusedCause } }],
  ['error', { ok: false, error: { kind: 'unreachable', cause: serverCause } }],
  ['html', {
    ok: false,
    error: { kind: 'unreachable', reason: 'keyUnchecked', cause: proxyCause },
  }],
] as const;

describe('checking a key against a loopback model endpoint', () => {
  let answer: keyof typeof modelListReplies | 'slow';
  let requestReceived: (() => void) | undefined;
  const server = http.createServer((_request, response) => {
    requestReceived?.();
    if (answer === 'slow') return;
    const [status, contentType, body] = modelListReplies[answer];
    response.writeHead(status, { 'content-type': contentType });
    response.end(body);
  });

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    vi.stubEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  const probe = (token: SignInToken) => claudeTestService(undefined, { key: token });

  it.each(modelListCases)('handles the %s model-list reply', async (reply, expected) => {
    answer = reply;
    const result = await validateKey(canary, probe);
    expect(result).toMatchObject(expected);
    if (reply === 'error') expect(result).not.toHaveProperty('error.reason');
  });

  it('waits 20 seconds before reporting no answer', async () => {
    answer = 'slow';
    const received = new Promise<void>((resolve) => { requestReceived = resolve; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const pending = validateKey(canary, probe).then((result) => {
        settled = true;
        return result;
      });
      await waitForStep(received, 'model-list request');
      await vi.advanceTimersByTimeAsync(19_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const result = await pending;
      expect(result).toMatchObject({
        ok: false,
        error: { kind: 'unreachable', cause: 'No answer' },
      });
      expect(result).not.toHaveProperty('error.reason');
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps a probe fault as the cause when the key cannot be checked', async () => {
  const result = await validateKey(canary, () => ({
    async checkSignIn() {
      throw new SyntaxError('Unexpected token <');
    },
  }));
  expect(result).toMatchObject({
    ok: false,
    error: { kind: 'unreachable', reason: 'keyUnchecked', cause: 'Unexpected token <' },
  });
});

it('names the provider, and keeps its exact words, when the key check meets a spent cap', async () => {
  const said = 'Usage cap for this account.';
  const fetch = async () => Response.json({ error: { code: 'insufficient_quota', message: said } }, { status: 429 });
  const models = { fast: 'f', standard: 's', thorough: 't' };
  const result = await validateKey(canary, (token) => openAiService({
    base: 'https://models.example/v1', key: token, models, fetch, maxRetries: 0, provider: 'openai',
  }));
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(`OpenAI said 429: ${said}`) } });
});
