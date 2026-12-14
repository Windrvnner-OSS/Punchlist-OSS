// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { control, type CloudProvider } from '../../src/control';
import { modelService } from '../../src/backend/model';
import { providerSignIn } from '../../src/host/providerSignIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ok, resultValue } from '../../src/domain/result';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture, processTimeout, processWait } from './hostLifecycleHarness';
import { noted } from '../../src/ports/errorNotes';

const PDF = Buffer.from('%PDF-1.7\nsource for this answer');
const MODEL = 'https://model.example.test';
const IDENTITY = 'https://sign-in.example.test';
const MODEL_TIERS = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };

const ADDRESSES = {
  gateway: `${MODEL}/v1`,
  azure: `${MODEL}/openai/v1`,
  bedrock: MODEL,
  vertex: `${MODEL}/v1/projects/project/locations/global/publishers/anthropic/models`,
  chatgpt: '',
};

function deployment(provider: CloudProvider) {
  return {
    ...control,
    models: {
      ...control.models, ...MODEL_TIERS, service: provider, address: ADDRESSES[provider], api: 'chat' as const,
    },
    signIn: { sso: true, apiKey: false, clientId: 'app-client', clientSecret: '' },
    gateway: {
      ...control.gateway, authorize: `${IDENTITY}/authorize`, token: `${IDENTITY}/token`, scope: 'inference',
    },
    azure: { ...control.azure, tenant: 'tenant' },
    bedrock: {
      ...control.bedrock, region: 'us-east-1', ssoRegion: 'us-east-1',
      startUrl: 'https://example.awsapps.com/start', account: '000000000001', role: 'ModelUser',
    },
  };
}

function identityStandIn(provider: CloudProvider) {
  let issued = 0;
  const identity: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    switch (url.pathname) {
      case '/client/register':
        return Response.json({ clientId: 'app-client', clientSecret: 'device-secret' });
      case '/device_authorization':
        return Response.json({
          deviceCode: 'device-code', verificationUriComplete: IDENTITY, expiresIn: 60, interval: 0.01,
        });
      case '/federation/credentials':
        return Response.json({
          roleCredentials: {
            accessKeyId: `credential-${++issued}`, secretAccessKey: 'temporary-secret',
            sessionToken: 'role-session', expiration: Date.now() + 60_000,
          },
        });
      default:
        if (provider === 'bedrock') return Response.json({ accessToken: 'portal-session' });
        expect(new URLSearchParams(String(init?.body)).get('code')).toBe('allowed');
        return Response.json({ access_token: `credential-${++issued}`, expires_in: 60, token_type: 'Bearer' });
    }
  };
  return identity;
}

async function approveInBrowser(authorization: string) {
  const url = new URL(authorization);
  const redirect = url.searchParams.get('redirect_uri');
  if (!redirect) return; // IAM Identity Center reports browser approval at its token endpoint.
  const callback = new URL(redirect);
  expect(['127.0.0.1', 'localhost']).toContain(callback.hostname);
  callback.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: 'allowed' }).toString();
  expect((await fetch(callback)).status).toBe(200);
}

function modelReply(provider: CloudProvider) {
  if (provider === 'gateway') return { choices: [{ message: { content: 'Answer' } }] };
  if (provider === 'azure') {
    return { id: 'answer', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Answer' }] }] };
  }
  return { content: [{ type: 'text', text: 'Answer' }], usage: { input_tokens: 10, output_tokens: 1 } };
}

function modelStandIn(provider: CloudProvider) {
  const inferences: { credential: string; body: string }[] = [];
  const model: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    expect(url.origin).toBe(MODEL);
    if (provider === 'gateway' && url.pathname === '/v1/files') {
      const form = init?.body;
      if (!(form instanceof FormData)) throw new Error('The gateway upload expected form data.');
      const file = form.get('file');
      if (!(file instanceof File)) throw new Error('The gateway upload expected a file.');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(PDF);
      return Response.json({ id: 'file-pdf' });
    }
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const credential = provider === 'bedrock'
      ? /Credential=([^/]+)\//.exec(authorization)?.[1] ?? ''
      : authorization.replace(/^Bearer /, '');
    inferences.push({ credential, body: String(init?.body) });
    return inferences.length === 1 ? Response.json({}, { status: 401 }) : Response.json(modelReply(provider));
  };
  return { model, inferences };
}

// Vertex AI renews from its refresh token instead: tests/host/vertexAccount.test.ts.
it.each(['gateway', 'azure', 'bedrock'] as const)(
  '%s uses replacement credentials for the same work after refusal or expiry',
  async (provider) => {
    const config = deployment(provider);
    const exchange = providerSignIn(config)!;
    const identity = identityStandIn(provider);
    const { model, inferences } = modelStandIn(provider);
    const browser = vi.fn(approveInBrowser);
    let now = Date.now();
    const holder = tokenHolder({ waitMs: 0, now: () => now });
    const signIn = hostSignIn({
      holder, apiKey: false, validate: async () => ok(undefined), openBrowser: browser,
      browserSignIn: (io) => exchange({ ...io, fetch: identity }),
    });
    const service = modelService({ config, fetch: model, token: holder }).service;
    try {
      expect(await signIn.status()).toMatchObject({ value: { sso: true, apiKey: false, signedIn: false } });
      expect(await signIn.signIn()).toMatchObject({ ok: true });
      expect(await holder.credential()).toMatchObject({ kind: 'sso' });
      const file = await service.upload({ name: 'Original.pdf', bytes: PDF });
      const complete = (prompt: string) => service.complete({ model: 'fast', prompt, files: [file] });

      await expect(complete('Keep this prompt')).rejects.toMatchObject({ signedOut: true });
      expect(await signIn.signIn()).toMatchObject({ ok: true });
      await expect(complete('Keep this prompt')).resolves.toBe('Answer');
      expect(browser).toHaveBeenCalledTimes(2);
      expect(inferences.map((call) => call.credential)).toEqual(['credential-1', 'credential-2']);
      expect(inferences[1].body).toBe(inferences[0].body);
      expect(inferences[0].body).toContain('Keep this prompt');
      expect(inferences[0].body).toContain(provider === 'gateway' ? 'file-pdf' : PDF.toString('base64'));

      now = (await holder.credential()).expiresAt!;
      await expect(complete('Follow-up prompt')).rejects.toMatchObject({ signedOut: true });
      expect(await signIn.signIn()).toMatchObject({ ok: true });
      await expect(complete('Follow-up prompt')).resolves.toBe('Answer');
      expect(browser).toHaveBeenCalledTimes(3);
      expect(inferences.map((call) => call.credential)).toEqual(['credential-1', 'credential-2', 'credential-3']);
      expect(inferences[2].body).toContain('Follow-up prompt');
    } finally {
      signIn.close();
    }
  },
  processTimeout,
);

const waitEnds = ['login', 'disconnect', 'shutdown'] as const;
it.each(waitEnds)('a refused provider call admitted by the host ends on %s', async (end) => {
  const config = deployment('gateway');
  const { model, inferences } = modelStandIn('gateway');
  const holder = tokenHolder({ waitMs: 0, token: 'initial-key' });
  const signin = hostSignIn({ holder, apiKey: true, validate: async () => ok(undefined) });
  const service = modelService({ config, fetch: model, token: holder }).service;
  const options = fixture();
  const host = resultValue(await startHost({ ...options, storeServices: hostServices, holder, signin }));
  const first = new AbortController();
  const second = new AbortController();
  const catalog = createCatalogPeer(second.signal);
  const signIn = (input: { status: true } | { key: string }) => host.accept(
    async (runtime) => ok(await catalog(runtime, { method: 'catalog.dispatch', payload: { name: 'SignIn', input } })),
    second.signal,
  );
  try {
    const prompt = 'Do not drop this request';
    const pending = host.accept(async () => ok(await service.complete({ model: 'fast', prompt })), first.signal);
    void pending.catch((error) => noted(error, 'a failure this test lets happen'));
    // the wait state is read through the host's status command; the service raises no event for it
    await vi.waitFor(async () => {
      expect(await signIn({ status: true })).toMatchObject({
        value: { ok: true, value: { data: { signedIn: false, waiting: true } } },
      });
    }, processWait);
    if (end === 'login') {
      expect(await signIn({ key: 'replacement-key' })).toMatchObject({ value: { ok: true } });
      expect(await pending).toEqual(ok('Answer'));
      expect(inferences.map((call) => call.credential)).toEqual(['initial-key', 'replacement-key']);
      expect(inferences[1].body).toEqual(inferences[0].body);
    } else {
      if (end === 'disconnect') first.abort();
      else await host.close();
      await expect(pending).rejects.toMatchObject({ signedOut: true });
      expect(holder.waiting()).toBe(false);
      expect(inferences).toHaveLength(1);
    }
  } finally {
    first.abort();
    signin.close();
    await host.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
