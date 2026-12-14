// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { memoryStore } from './chatgptStandIn';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { Server } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { tokenHolder } from '../../src/backend/signInToken';
import { control } from '../../src/control';
import { resultValue, ok } from '../../src/domain/result';
import { configuredAccount } from '../../src/host/hostAccount';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices } from '../../src/host/runtime';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { deferred } from '../fixtures/deferred';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { timings } = real.control;
  return { ...real, control: { ...real.control, timings: { ...timings, aiRetryWait: 100 } } };
});

const origin = 'https://north.example.test';
const config = {
  ...control,
  models: { ...control.models, service: 'north' as const, address: origin },
  signIn: { ...control.signIn, apiKey: true, sso: true, clientId: 'public-client' },
};
const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
  vi.restoreAllMocks();
});

interface Scenario {
  refuseCode?: boolean;
  initialBodyError?: Error;
  refuseRefresh?: boolean;
  expired?: boolean;
  requireBasic?: boolean;
  deadline?: () => AbortSignal;
  refreshGate?: Promise<void>;
  lifetime?: null;
  serverErrors?: number;
  brokenBodies?: number;
  emptyReplies?: number;
  omitRotation?: boolean;
  /** a 200 reply without North's required `token` field */
  noIdToken?: boolean;
  /** the first renewal's 200 reply lacks `token` */
  firstRenewalWithoutIdToken?: boolean;
  onRefresh?: (number: number, signal: AbortSignal) => void | Promise<void>;
}

function approvalCallback(link: URL) {
  expect(link.origin + link.pathname).toBe(`${origin}/api/oauth/authorize`);
  expect(link.searchParams.get('client_id')).toBe('public-client');
  expect(link.searchParams.get('response_type')).toBe('code');
  expect(link.searchParams.get('code_challenge_method')).toBe('S256');
  expect(link.searchParams.get('scope')).toBe('offline_access');
  const callback = new URL(link.searchParams.get('redirect_uri')!);
  expect(callback.href).toBe('http://127.0.0.1:8765/callback');
  callback.searchParams.set('state', link.searchParams.get('state')!);
  callback.searchParams.set('code', 'test-code');
  return callback;
}

function expectTokenRequest(url: Parameters<typeof fetch>[0], init?: RequestInit) {
  const body = init?.body as URLSearchParams;
  expect(url).toBe(`${origin}/api/oauth/token`);
  expect(init?.method).toBe('POST');
  expect(body.get('client_id')).toBe('public-client');
  expect(new Headers(init?.headers).has('authorization')).toBe(false);
  expect(body.has('client_secret')).toBe(false);
  return body;
}

function expectCodeExchange(body: URLSearchParams, link: URL) {
  expect(body.get('code')).toBe('test-code');
  expect(body.get('redirect_uri')).toBe(link.searchParams.get('redirect_uri'));
  const challenge = createHash('sha256').update(body.get('code_verifier')!).digest('base64url');
  expect(challenge).toBe(link.searchParams.get('code_challenge'));
}

function firstRefreshFault(scenario: Scenario) {
  let serverErrorsLeft = scenario.serverErrors ?? 0;
  let brokenBodiesLeft = scenario.brokenBodies ?? 0;
  let emptyRepliesLeft = scenario.emptyReplies ?? 0;
  return () => {
    if (serverErrorsLeft > 0) {
      serverErrorsLeft--;
      return new Response('maintenance window', { status: 503 });
    }
    if (emptyRepliesLeft > 0) {
      emptyRepliesLeft--;
      return new Response('');
    }
    if (brokenBodiesLeft > 0) {
      brokenBodiesLeft--;
      return new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError('terminated')) }));
    }
  };
}

function firstRenewalWithout(scenario: Scenario, grants: string[], grant: string) {
  return !!scenario.firstRenewalWithoutIdToken && grant === 'refresh_token'
    && grants.filter((name) => name === 'refresh_token').length === 1;
}

function tokenFaultOrUnrotatedReply(scenario: Scenario, jwt: string, grant: string) {
  if (grant === 'authorization_code' && scenario.initialBodyError) {
    return new Response(new ReadableStream({ start: (stream) => stream.error(scenario.initialBodyError) }));
  }
  if (grant === 'authorization_code' ? scenario.refuseCode : scenario.refuseRefresh) {
    return Response.json({ error: 'invalid_grant', error_description: 'test-code' }, { status: 400 });
  }
  if (grant === 'refresh_token' && scenario.omitRotation) {
    return Response.json({ access_token: jwt, token: 'id-token', expires_in: scenario.lifetime });
  }
}

function tokenEndpoint(scenario: Scenario, jwt: string, authorizationLink: () => URL) {
  const grants: string[] = [];
  let latestRefresh = '';
  const fault = firstRefreshFault(scenario);
  const fetcher: typeof fetch = async (url, init) => {
    const body = expectTokenRequest(url, init);
    const grant = body.get('grant_type')!;
    grants.push(grant);
    if (scenario.requireBasic) {
      return Response.json({ error: 'invalid_client' }, {
        status: 401, headers: { 'www-authenticate': 'Basic' },
      });
    }
    if (grant === 'authorization_code') {
      expectCodeExchange(body, authorizationLink());
    } else {
      expect(body.get('refresh_token')).toBe(latestRefresh);
      await scenario.onRefresh?.(grants.length - 1, init!.signal!);
      if (grants.length === 2) {
        await scenario.refreshGate;
        const failure = fault();
        if (failure) return failure;
      }
    }
    const reply = tokenFaultOrUnrotatedReply(scenario, jwt, grant);
    if (reply) return reply;
    latestRefresh = `refresh-${grants.length}`;
    return Response.json({
      access_token: jwt,
      ...(scenario.noIdToken || firstRenewalWithout(scenario, grants, grant) ? {} : { token: 'id-token' }),
      refresh_token: latestRefresh, expires_in: scenario.lifetime,
    });
  };
  return { fetcher, grants };
}

function setup(scenario: Scenario = {}) {
  const holder = tokenHolder({ waitMs: 0 });
  let link: URL;
  const exp = Math.floor(Date.now() / 1000) + (scenario.expired ? -1 : 3600);
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;
  const { fetcher, grants } = tokenEndpoint(scenario, jwt, () => link);
  const deadline = scenario.deadline;
  const account = configuredAccount(true, config, holder, memoryStore().store, { fetch: fetcher, deadline });
  const signin = hostSignIn({ holder, account, apiKey: true, validate: async () => ok(undefined) });
  open.push(signin.close);
  const status = async () => resultValue(await signin.status());
  function approved(address: string) {
    link = new URL(address);
    return approvalCallback(link);
  }
  async function start() {
    expectOk(await signin.signIn());
    return approved((await status()).link!);
  }
  return { account, approved, grants, holder, jwt, signin, start, status };
}

it('exchanges a loopback code without a second login command', async () => {
  const { holder, jwt, start, status } = setup();
  const responseOk = (await fetch(await start())).ok;
  expect(responseOk).toBe(true);
  await expect.poll(status).toMatchObject({ signedIn: true });
  expect(await holder.get()).toBe(jwt);
});

it('uses JWT expiry when the North token response has a null lifetime', async () => {
  const { holder, jwt, signin, start } = setup({ lifetime: null });
  expectOk(await signin.complete!((await start()).href));
  expect(await holder.get()).toBe(jwt);
});

it('rotates the refresh token on each renewal', async () => {
  const { account, holder, grants, jwt, signin, start, status } = setup();
  expect(await status()).toMatchObject({ sso: true, apiKey: true });
  expectOk(await signin.complete!((await start()).href));
  expect(await holder.get()).toBe(jwt);
  await account!.renew();
  await account!.renew();
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});

it('rejects the wrong state and accepts a pasted callback once', async () => {
  const { grants, signin, start } = setup();
  const callback = await start();
  const wrong = new URL(callback);
  wrong.searchParams.set('state', 'wrong');
  expect((await signin.complete!(wrong.href)).ok).toBe(false);
  expect(grants).toEqual([]);
  expectOk(await signin.complete!(callback.href));
  expect((await signin.complete!(callback.href)).ok).toBe(false);
});

it('does not reuse a refused authorization code or return the refusal body', async () => {
  const { grants, signin, start } = setup({ refuseCode: true });
  const callback = await start();
  const refused = await signin.complete!(callback.href);
  expect(refused.ok).toBe(false);
  expect(JSON.stringify(refused)).not.toContain('test-code');
  expect((await signin.complete!(callback.href)).ok).toBe(false);
  expect(grants).toEqual(['authorization_code']);
});

it('drops the pending link at the timeout', async () => {
  const deadline = new AbortController();
  const { grants, signin, start, status } = setup({ deadline: () => deadline.signal });
  const callback = await start();
  deadline.abort(new DOMException('Timed out', 'TimeoutError'));
  await vi.waitFor(async () => expect((await status()).link).toBeUndefined());
  expect((await signin.complete!(callback.href)).ok).toBe(false);
  expect(grants).toEqual([]);
});

it('cancels the pending attempt when a developer token is accepted', async () => {
  const { account, grants, signin, start, holder } = setup();
  const callback = await start();
  expectOk(await signin.paste('developer-token'));
  expect((await signin.complete!(callback.href)).ok).toBe(false);
  await account!.renew();
  expect(grants).toEqual([]);
  expect(await holder.get()).toBe('developer-token');
});

it('does not offer North account sign-in without a client ID or when SSO is off', () => {
  const holder = tokenHolder({ waitMs: 0 });
  for (const settings of [{ clientId: '' }, { sso: false }]) {
    const changed = { ...config, signIn: { ...config.signIn, ...settings } };
    expect(configuredAccount(true, changed, holder, memoryStore().store)).toBeUndefined();
  }
});

it('drops the callback when the host aborts the attempt', async () => {
  const { grants, signin, start, status } = setup();
  const callback = await start();
  signin.close();
  expect((await status()).link).toBeUndefined();
  expect((await signin.complete!(callback.href)).ok).toBe(false);
  expect(grants).toEqual([]);
});

it('opens a new approval after a refused refresh and never submits that token again', async () => {
  const { account, grants, signin, start, status } = setup({ refuseRefresh: true });
  const callback = await start();
  expectOk(await signin.complete!(callback.href));
  await account!.renew();
  expect((await status()).link).toBeDefined();
  expect((await signin.complete!(callback.href)).ok).toBe(false);
  await start();
  expect(grants).toEqual(['authorization_code', 'refresh_token']);
});

it('does not accept a JWT whose expiry has already passed', async () => {
  const { holder, signin, start } = setup({ expired: true });
  expect((await signin.complete!((await start()).href)).ok).toBe(false);
  expect(holder.signedIn()).toBe(false);
});

it('does not retry a code exchange with Basic authentication when challenged', async () => {
  const { grants, signin, start } = setup({ requireBasic: true });
  expect((await signin.complete!((await start()).href)).ok).toBe(false);
  expect(grants).toEqual(['authorization_code']);
});

function refuseLoopback(error: Error) {
  vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
    queueMicrotask(() => this.emit('error', error));
    return this;
  });
}

it('keeps the registered redirect usable by paste and notes the failed bind', async () => {
  refuseLoopback(Object.assign(new Error('Port in use', { cause: new Error('bind refused') }), { code: 'EADDRINUSE' }));
  const notes: string[] = [];
  installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
  try {
    const { signin, start } = setup();
    const callback = await start();
    expectOk(await signin.complete!(callback.href));
    expect(notes).toEqual([expect.stringContaining('Port in use: bind refused')]);
    for (const secret of [callback.href, callback.searchParams.get('state')!, 'test-code']) {
      expect(notes.join('')).not.toContain(secret);
    }
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps the initial token reply body failure instead of interpreting it as an empty reply', async () => {
  refuseLoopback(Object.assign(new Error('Port in use'), { code: 'EADDRINUSE' }));
  const cause = Object.assign(new Error('transport reset\n原文'), { provider: 'north', model: 'fixture-model' });
  const { signin, start, status } = setup({ initialBodyError: new Error('token stream closed', { cause }) });
  expect((await signin.complete!((await start()).href)).ok).toBe(false);
  expect(await status()).toMatchObject({
    problem: expect.stringContaining('north (fixture-model): token stream closed: transport reset\n原文'),
  });
});

it('joins a refresh already in flight instead of exchanging the same rotating token twice', async () => {
  const gate = deferred<void>();
  const { account, grants, signin, start } = setup({ refreshGate: gate.promise });
  expectOk(await signin.complete!((await start()).href));
  const renewal = account!.renew();
  await expect.poll(() => grants).toEqual(['authorization_code', 'refresh_token']);
  const login = signin.signIn();
  gate.resolve();
  await renewal;
  expectOk(await login);
  expect(grants).toEqual(['authorization_code', 'refresh_token']);
});

it('starts and finishes North account sign-in through the existing catalog command', async () => {
  const { approved, jwt, signin } = setup();
  await withCatalogHost(async (host) => {
    const session = createCatalogSession(host.active()!.store);
    try {
      const started = resultValue(await session.dispatch({ name: 'SignIn', input: { sso: true } }));
      expect(started).toMatchObject({ kind: 'action', data: { signedIn: false, sso: true } });
      const callback = approved((started as { data: { link: string } }).data.link).href;
      const finished = await session.dispatch({ name: 'SignIn', input: { callback } });
      expect(finished).toEqual({
        ok: true, value: { kind: 'action', data: { signedIn: true, waiting: false, sso: true, apiKey: true } },
      });
      expect(JSON.stringify(finished)).not.toContain(jwt);
      expect(JSON.stringify(finished)).not.toContain(callback);
    } finally {
      session.dispose();
    }
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
}, processTimeout);

it('keeps a paused request waiting through an unreachable renewal and resumes it on the retry', async () => {
  const gate = deferred<void>();
  const { account, holder, signin, start } = setup({ refreshGate: gate.promise });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  const renewal = account!.renew();
  gate.reject(new Error('Service unreachable'));
  await renewal;
  // The refresh token is kept, so the renewal runs again after the retry wait without a new approval (#1892).
  await expect(request).resolves.toEqual(expect.any(String));
  expect(holder.waiting()).toBe(false);
});

it('retries a renewal answered with an empty reply', async () => {
  const { account, grants, holder, signin, start } = setup({ emptyReplies: 1 });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  await account!.renew();
  await expect(request).resolves.toEqual(expect.any(String));
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});

it('retries a renewal whose response body cannot be read', async () => {
  const { account, grants, holder, signin, start } = setup({ brokenBodies: 1 });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  await account!.renew();
  await expect(request).resolves.toEqual(expect.any(String));
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});

it('retries a renewal the service answers with a server error', async () => {
  const { account, grants, holder, signin, start } = setup({ serverErrors: 1 });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  await account!.renew();
  await expect(request).resolves.toEqual(expect.any(String));
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});

it('keeps what the service said about a busy renewal in the failure log', async () => {
  const notes: string[] = [];
  installErrorNotes((note) => notes.push(`${note.what}: ${note.text}`));
  const { account, holder, signin, start } = setup({ serverErrors: 1 });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  await account!.renew();
  await request;
  installErrorNotes(undefined);
  expect(notes.join('\n')).toContain('maintenance window');
});

it('keeps the refresh token when a renewal returns none', async () => {
  const { account, grants, holder, signin, start } = setup({ omitRotation: true });
  expectOk(await signin.complete!((await start()).href));
  holder.refused(await holder.get());
  await account!.renew();
  holder.refused(await holder.get());
  await account!.renew();
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});

it('bounds a hung refresh without waiting for the browser deadline', async () => {
  const browser = new AbortController();
  const modelDeadline = new AbortController();
  const first = deferred<AbortSignal>();
  const retry = deferred<void>();
  const { signin, start, grants } = setup({
    deadline: () => browser.signal,
    async onRefresh(number, signal) {
      if (number === 1) {
        const aborted = once(signal, 'abort');
        first.resolve(signal);
        await aborted;
        signal.throwIfAborted();
      } else {
        retry.resolve();
      }
    },
  });
  expectOk(await signin.complete!((await start()).href));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let deadlines = 0;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms === control.timings.modelWait && ++deadlines === 1) return modelDeadline.signal;
    return timeout(ms);
  });
  const login = signin.signIn();
  try {
    const entered = await Promise.race([first.promise, login]);
    expect(entered).toBeInstanceOf(AbortSignal);
    expect(grants).toEqual(['authorization_code', 'refresh_token']);
    expect(deadlines).toBe(1);
    const reason = new DOMException('Controlled model deadline', 'TimeoutError');
    modelDeadline.abort(reason);
    expect((entered as AbortSignal).reason).toBe(reason);
    expect(await login).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(browser.signal.aborted).toBe(false);
    await retry.promise;
    expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
    expect(deadlines).toBe(2);
    expect(browser.signal.aborted).toBe(false);
  } finally {
    modelDeadline.abort();
    browser.abort();
    await login;
    signin.close();
  }
});

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

it('refuses a 200 reply that lacks the `token` field North documents as required', async () => {
  const { signin, start } = setup({ noIdToken: true });
  const result = await signin.complete!((await start()).href);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain('token');
});

it('retries a renewal whose 200 reply lacks the required `token` field', async () => {
  const { account, grants, holder, signin, start } = setup({ firstRenewalWithoutIdToken: true });
  expectOk(await signin.complete!((await start()).href));
  const request = holder.withRequest(new AbortController().signal, async () => {
    holder.refused(await holder.get());
    return holder.get();
  });
  await expect.poll(() => holder.waiting()).toBe(true);
  await account!.renew();
  await expect(request).resolves.toEqual(expect.any(String));
  expect(grants).toEqual(['authorization_code', 'refresh_token', 'refresh_token']);
});
