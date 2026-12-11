import { processDeadlines } from '../setup/processDeadlines';
import { describe, expect, it, vi } from 'vitest';
import { control, type CloudProvider, type Control } from '../../src/control';
import { tokenHolder } from '../../src/backend/signInToken';
import { modelService } from '../../src/backend/model';
import { timedOutBody } from './fixtures/transportFailure';

vi.setConfig(processDeadlines('testTimeout'));

/** the ChatGPT account service has its own tests (chatgptRoute.test.ts) */
type Provider = Exclude<CloudProvider, 'chatgpt'>;

const ROUTES: Record<Provider, { root: string; call: string; probe: string }> = {
  gateway: { root: '/v1', call: '/chat/completions', probe: '/models' },
  azure: { root: '/openai/v1', call: '/responses', probe: '/models' },
  bedrock: { root: '', call: '/model/small/invoke', probe: '/model/medium/count-tokens' },
  vertex: {
    root: '/v1/projects/test/locations/global/publishers/anthropic/models',
    call: '/small:rawPredict', probe: '/count-tokens:rawPredict',
  },
};
const REGION = 'us-east-1';
const PDF = Buffer.from('%PDF-1.7\nstand-in document');
const ROLE = JSON.stringify({ accessKeyId: 'test-user', secretAccessKey: 'test-secret', sessionToken: 'test-session' });

function modelReply(provider: Provider) {
  if (provider === 'gateway') return { choices: [{ message: { content: 'Accepted' } }] };
  if (provider === 'azure') {
    return { id: 'reply', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Accepted' }] }] };
  }
  return { content: [{ type: 'text', text: 'Accepted' }], usage: { input_tokens: 11, output_tokens: 2 } };
}

function standIn(provider: Provider) {
  const route = ROUTES[provider];
  const seen: { path: string; headers: Headers; body: string }[] = [];
  let rejection: Response | undefined;
  const address = `https://models.example.test${route.root}`;
  const models = { address, api: 'chat' as const, fast: 'small', standard: 'medium', thorough: 'large' };
  const config: Control = {
    ...control, models: { ...control.models, ...models, service: provider },
    bedrock: { ...control.bedrock, region: REGION },
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/models\.example\.test/);
    const path = new URL(String(url)).pathname;
    seen.push({ path, headers: new Headers(init?.headers), body: String(init?.body ?? '') });
    if (rejection) {
      const response = rejection;
      rejection = undefined;
      return response;
    }
    if (path === route.root + route.probe) return Response.json({ input_tokens: 1 });
    expect(path).toBe(route.root + route.call);
    return Response.json(modelReply(provider));
  };
  return { config, fetch, seen, rejectNext: (reply: Response) => { rejection = reply; } };
}

function expectHeaders(provider: Provider, headers: Headers, sso: boolean, token: string) {
  if (provider === 'azure' && !sso) {
    expect(headers.get('api-key')).toBe(token);
    expect(headers.has('authorization')).toBe(false);
  } else if (provider === 'vertex' && !sso) {
    expect(headers.get('x-goog-api-key')).toBe(token);
    expect(headers.has('authorization')).toBe(false);
  } else if (provider === 'bedrock' && sso) {
    expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=test-user\/\d+\/us-east-1\/bedrock/);
    expect(headers.get('x-amz-security-token')).toBe('test-session');
    expect(headers.get('authorization')).not.toContain('test-secret');
  } else {
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
  }
}

describe.each(['gateway', 'azure', 'bedrock', 'vertex'] as const)('%s sign-in', (provider) => {
  it('checks a pasted key and uses that route’s documented header', async () => {
    const fake = standIn(provider);
    const token = tokenHolder({ token: 'pasted-key' });
    const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
    await service.checkSignIn?.();
    expectHeaders(provider, fake.seen[0].headers, false, 'pasted-key');
    const body = fake.seen[0].body;
    if (provider === 'vertex') expect(JSON.parse(body)).toEqual({
      model: 'medium', messages: [{ role: 'user', content: 'Hello' }],
    });
    if (provider === 'bedrock') {
      const encoded = JSON.parse(body).input.invokeModel.body;
      expect(JSON.parse(Buffer.from(encoded, 'base64').toString())).toMatchObject({
        anthropic_version: 'bedrock-2023-05-31', max_tokens: 1,
      });
    }
  });

  it('keeps the same prompt and full PDF when sign-in is required again', async () => {
    const fake = standIn(provider);
    const needed = vi.fn();
    const accessToken = provider === 'bedrock' ? ROLE : 'access-token';
    const token = tokenHolder({ token: accessToken, details: { kind: 'sso' }, needed, waitMs: 3000 });
    const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
    const files = provider === 'gateway' ? [] : [await service.upload({ name: 'Original.pdf', bytes: PDF })];
    fake.rejectNext(provider === 'bedrock'
      ? Response.json({}, { status: 400, headers: { 'x-amzn-errortype': 'ExpiredTokenException' } })
      : Response.json({}, { status: 401 }));
    const pending = service.complete({ model: 'fast', prompt: 'Keep this prompt', files });
    await vi.waitFor(() => expect(needed).toHaveBeenCalledTimes(1));
    expect(token.waiting()).toBe(true);
    expectHeaders(provider, fake.seen[0].headers, true, accessToken);
    token.set('replacement-key');
    await expect(pending).resolves.toBe('Accepted');
    expectHeaders(provider, fake.seen[1].headers, false, 'replacement-key');
    expect(fake.seen[1].body).toBe(fake.seen[0].body);
    expect(fake.seen[0].body).toContain('Keep this prompt');
    if (files.length) expect(fake.seen[0].body).toContain(PDF.toString('base64'));
  });

  it('does not send an expired opaque credential', async () => {
    const fake = standIn(provider);
    let now = 100;
    const needed = vi.fn();
    const token = tokenHolder({ now: () => now, waitMs: 3000, needed });
    token.set('expired-token', { kind: 'sso', expiresAt: 200 });
    const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
    now = 200;
    const result = service.complete({ model: 'fast', prompt: 'Hold this' });
    expect(needed).toHaveBeenCalledOnce();
    expect(fake.seen).toHaveLength(0);
    token.set('replacement-key');
    await expect(result).resolves.toBe('Accepted');
  });
});

it.each(['bedrock', 'vertex'] as const)('%s keeps a credential after a permission refusal', async (provider) => {
  const fake = standIn(provider);
  const needed = vi.fn();
  const token = tokenHolder({ token: 'unchanged', waitMs: 0, needed });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  const input = { model: 'fast', prompt: 'q' };
  fake.rejectNext(Response.json({ message: 'Cannot use model API_KEY_INVALID' }, { status: 403 }));
  await expect(service.complete(input)).rejects.toMatchObject({ status: 403 });
  expect(token.signedIn()).toBe(true);
  await expect(service.complete(input)).resolves.toBe('Accepted');
  expect(fake.seen).toHaveLength(2);
  for (const { headers } of fake.seen) expectHeaders(provider, headers, false, 'unchanged');
  expect(needed).not.toHaveBeenCalled();
});

it.each(['bedrock', 'vertex'] as const)('keeps the %s refusal when its error body times out', async (provider) => {
  const fake = standIn(provider);
  const token = tokenHolder({ token: 'unchanged', waitMs: 0 });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  fake.rejectNext(timedOutBody(new Response(null, { status: 403 })));
  const error = await service.complete({ model: 'fast', prompt: 'q' }).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ status: 403 });
  expect(error).not.toHaveProperty('code', 'unreachable');
  expect(fake.seen).toHaveLength(1);
  expect(await token.get()).toBe('unchanged');
});

it('drops an explicitly expired Bedrock credential without replaying it when the error body times out', async () => {
  const fake = standIn('bedrock');
  const needed = vi.fn();
  const token = tokenHolder({ token: 'old', waitMs: 0, needed });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  const input = { model: 'fast', prompt: 'q' };
  const headers = { 'x-amzn-errortype': 'ExpiredTokenException' };
  fake.rejectNext(timedOutBody(new Response(null, { status: 403, headers })));
  await expect(service.complete(input)).rejects.toMatchObject({ signedOut: true });
  expect(needed).toHaveBeenCalledOnce();
  expect(fake.seen).toHaveLength(1);
  token.set('new');
  await expect(service.complete(input)).resolves.toBe('Accepted');
  expectHeaders('bedrock', fake.seen[1].headers, false, 'new');
});

it.each([
  { code: 'ExpiredTokenException', signsOut: true },
  { code: 'ExpiredToken', signsOut: true },
  { code: 'com.amazonaws.bedrock#ExpiredTokenException:http', signsOut: true },
  { code: 'UnrecognizedClientException', signsOut: true },
  { code: 'UnrecognizedClient', signsOut: true },
  { code: 'InvalidClientTokenIdException', signsOut: true },
  { code: 'InvalidClientTokenId', signsOut: true },
  { code: 'MissingAuthenticationTokenException', signsOut: true },
  { code: 'MissingAuthenticationToken', signsOut: true },
  { code: 'AccessDeniedException', signsOut: false },
] as const)('Bedrock 403 $code requires sign-in again: $signsOut', async ({ code, signsOut }) => {
  const fake = standIn('bedrock');
  const needed = vi.fn(() => {
    expect(token.signedIn()).toBe(false);
    token.set('new');
  });
  const token = tokenHolder({ token: 'old', waitMs: 0, needed });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  const headers = { 'x-amzn-errortype': code };
  fake.rejectNext(Response.json({}, { status: 403, headers }));
  const result = service.complete({ model: 'fast', prompt: 'q' });
  if (signsOut) {
    await expect(result).resolves.toBe('Accepted');
    expect(needed).toHaveBeenCalledOnce();
    expect(fake.seen).toHaveLength(2);
    expectHeaders('bedrock', fake.seen[1].headers, false, 'new');
  } else {
    await expect(result).rejects.toMatchObject({ status: 403 });
    expect(needed).not.toHaveBeenCalled();
    expect(token.signedIn()).toBe(true);
    expect(fake.seen).toHaveLength(1);
  }
  expectHeaders('bedrock', fake.seen[0].headers, false, 'old');
});

it.each([
  { provider: 'bedrock', body: { __type: 'UnrecognizedClientException' } },
  { provider: 'bedrock', body: { code: 'UnrecognizedClientException' } },
  { provider: 'vertex', body: { error: { details: [{ reason: 'API_KEY_INVALID' }] } } },
] as const)('$provider signs in again for an explicit credential error (400)', async (fixture) => {
  const fake = standIn(fixture.provider);
  const needed = vi.fn(() => {
    expect(token.signedIn()).toBe(false);
    token.set('new');
  });
  const token = tokenHolder({ token: 'old', waitMs: 0, needed });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  fake.rejectNext(Response.json(fixture.body, { status: 400 }));
  await expect(service.complete({ model: 'fast', prompt: 'q' })).resolves.toBe('Accepted');
  expect(needed).toHaveBeenCalledOnce();
  expect(fake.seen).toHaveLength(2);
  expectHeaders(fixture.provider, fake.seen[0].headers, false, 'old');
  expectHeaders(fixture.provider, fake.seen[1].headers, false, 'new');
});

it('does not mistake an ordinary 400 mentioning a credential code for a sign-out', async () => {
  const fake = standIn('vertex');
  const token = tokenHolder({ token: 'unchanged', waitMs: 0 });
  const { service } = modelService({ config: fake.config, fetch: fake.fetch, token });
  fake.rejectNext(Response.json({ error: { message: 'Cannot use model API_KEY_INVALID' } }, { status: 400 }));
  await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ status: 400 });
  expect(token.signedIn()).toBe(true);
});

it.each([
  { provider: 'bedrock', code: 'ECONNREFUSED' },
  { provider: 'bedrock', code: 'ECONNRESET' },
  { provider: 'vertex', code: 'ECONNREFUSED' },
  { provider: 'vertex', code: 'ECONNRESET' },
] as const)('retries $provider inference after $code', async ({ provider, code }) => {
  const fake = standIn(provider);
  const token = tokenHolder({ token: 'pasted-key' });
  const fetch = vi.fn<typeof globalThis.fetch>(fake.fetch).mockRejectedValueOnce(
    new TypeError('fetch failed', { cause: { code } }),
  );
  const { service } = modelService({ config: fake.config, fetch, token });
  await expect(service.complete({ model: 'fast', prompt: 'Same prompt' })).resolves.toBe('Accepted');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fake.seen).toHaveLength(1);
});
