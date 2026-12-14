// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { expectOk } from '../expectOk';
import { tokenHolder, withSignInCap } from '../../src/backend/signInToken';
import { control } from '../../src/control';
import { resultValue, ok } from '../../src/domain/result';
import { accountRetryWait } from '../../src/host/oauthAccountFlow';
import { configuredAccount } from '../../src/host/hostAccount';
import { hostSignIn } from '../../src/host/hostSignIn';
import { modelService } from '../../src/backend/model';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { memoryStore } from './chatgptStandIn';

vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { timings } = real.control;
  return { ...real, control: { ...real.control, timings: { ...timings, aiRetryWait: 50 } } };
});

const config = {
  ...control,
  models: { ...control.models, service: 'vertex' as const, address: 'https://aiplatform.googleapis.com' },
  signIn: { ...control.signIn, sso: true, clientId: 'google-client' },
};
const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const CLOUD = 'https://www.googleapis.com/auth/cloud-platform';
const TOKEN = 'https://oauth2.googleapis.com/token';
const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

interface Scenario {
  /** replies to the nth refresh request, counted from 1; the default is a fresh access token */
  refresh?: (attempt: number) => Response | undefined;
  /** the client secret Google issued with the Desktop client, when the control file names one */
  clientSecret?: string;
  /** replaces the answer to the nth request carrying the authorization code, counted from 1 */
  codeReply?: (attempt: number) => Response | undefined;
  /** whether the first token reply carries a refresh token (Google always sends one to installed apps) */
  firstRefreshToken?: boolean;
}

function setup(scenario: Scenario = {}) {
  // as the host wires it: a refused or expired credential asks the account to renew
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  const requests: URLSearchParams[] = [];
  let link!: URL;
  const fetcher: typeof fetch = async (url, init) => {
    expect(url).toBe(TOKEN);
    expect(init?.method).toBe('POST');
    const body = init?.body as URLSearchParams;
    expect(body.get('client_id')).toBe('google-client');
    expect(body.get('client_secret') ?? '').toBe(scenario.clientSecret ?? '');
    requests.push(body);
    if (body.get('grant_type') === 'authorization_code') {
      const challenge = createHash('sha256').update(body.get('code_verifier')!).digest('base64url');
      expect(challenge).toBe(link.searchParams.get('code_challenge'));
      const attempt = requests.filter((sent) => sent.get('grant_type') === 'authorization_code').length;
      const replaced = scenario.codeReply?.(attempt);
      if (replaced) return replaced;
      return Response.json({
        access_token: 'access-1', token_type: 'Bearer', expires_in: 3599, scope: CLOUD,
        ...(scenario.firstRefreshToken === false ? {} : { refresh_token: 'refresh-1' }),
      });
    }
    const attempt = requests.filter((sent) => sent.get('grant_type') === 'refresh_token').length;
    return scenario.refresh?.(attempt)
      ?? Response.json({ access_token: `access-${attempt + 1}`, token_type: 'Bearer', expires_in: 3599 });
  };
  const signIn = { ...config.signIn, clientSecret: scenario.clientSecret ?? '' };
  const account = configuredAccount(true, { ...config, signIn }, holder, memoryStore().store, { fetch: fetcher });
  asked.renew = () => { void account?.renew(); };
  const signin = hostSignIn({ holder, account, apiKey: true, validate: async () => ok(undefined) });
  open.push(signin.close);
  async function approve() {
    expectOk(await signin.signIn());
    link = new URL(resultValue(await signin.status()).link!);
    const callback = new URL(link.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', link.searchParams.get('state')!);
    callback.searchParams.set('code', 'good-code');
    return callback;
  }
  return { account: account!, approve, holder, link: () => link, requests, signin };
}

it('asks Google for the sign-in, not the ChatGPT account', async () => {
  const { approve, link } = setup();
  await approve();
  expect(link().origin + link().pathname).toBe(AUTHORIZE);
  expect(link().searchParams.get('scope')).toBe('https://www.googleapis.com/auth/cloud-platform');
  expect(link().searchParams.get('code_challenge_method')).toBe('S256');
  expect(link().searchParams.has('access_type')).toBe(false);
  // neither Google's guide nor google-auth-library-nodejs nor gcloud's browser flow sets a prompt
  expect(link().searchParams.has('prompt')).toBe(false);
  expect(new URL(link().searchParams.get('redirect_uri')!).hostname).toBe('127.0.0.1');
});

it('renews the access token from the kept refresh token without a new approval', async () => {
  const { account, approve, holder, requests, signin } = setup();
  expectOk(await signin.complete!((await approve()).href));
  expect(await holder.get()).toBe('access-1');
  await account.renew();
  const renewal = requests[1];
  expect(renewal.get('grant_type')).toBe('refresh_token');
  expect(renewal.get('refresh_token')).toBe('refresh-1');
  expect(await holder.get()).toBe('access-2');
  expect(resultValue(await signin.status()).link).toBeUndefined();
});

it('keeps the refresh token when a renewal reply names none', async () => {
  const { account, approve, requests, signin } = setup();
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  await account.renew();
  expect(requests.map((sent) => sent.get('refresh_token'))).toEqual([null, 'refresh-1', 'refresh-1']);
});

it('opens a new approval when Google refuses the refresh token as spent', async () => {
  const refuse = () => Response.json({ error: 'invalid_grant', error_description: 'Token expired or revoked' }, {
    status: 400,
  });
  const { account, approve, requests, signin } = setup({ refresh: refuse });
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  expect(requests.filter((sent) => sent.get('grant_type') === 'refresh_token')).toHaveLength(1);
});

it.each([503, 429, 408])('retries a refresh Google answers with HTTP %s, with no new approval', async (status) => {
  const outage = (attempt: number) => (attempt === 1 ? new Response('try later', { status }) : undefined);
  const { account, approve, holder, requests, signin } = setup({ refresh: outage });
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  await expect.poll(() => requests.length, { timeout: 3000 }).toBe(3);
  expect(requests[2].get('refresh_token')).toBe('refresh-1');
  await expect.poll(() => holder.get(), { timeout: 3000 }).toBe('access-3');
  expect(resultValue(await signin.status()).link).toBeUndefined();
});

it('keeps the refresh token out of the notes when the renewal request fails', async () => {
  const notes: string[] = [];
  installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
  try {
    const failing = () => {
      throw new TypeError('socket closed after refresh-1 was sent');
    };
    const { account, approve, signin } = setup({ refresh: failing });
    expectOk(await signin.complete!((await approve()).href));
    await account.renew();
    expect(notes.join('\n')).toContain('socket closed');
    expect(notes.join('\n')).not.toContain('refresh-1');
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps what Google said when it refuses the refresh token as spent', async () => {
  const notes: string[] = [];
  installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
  try {
    const spent = () => Response.json({ error: 'invalid_grant', error_description: 'Token has been revoked' }, {
      status: 400,
    });
    const { account, approve, signin } = setup({ refresh: spent });
    expectOk(await signin.complete!((await approve()).href));
    await account.renew();
    expect(notes.join('\n')).toContain('Token has been revoked');
  } finally {
    installErrorNotes(undefined);
  }
});

it('stays signed in until expiry, then asks again, when the reply carries no refresh token', async () => {
  const { account, approve, holder, requests, signin } = setup({ firstRefreshToken: false });
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  expect(requests).toHaveLength(1);
  expect(await holder.get()).toBe('access-1');
  expect(holder.signedIn()).toBe(true);
});

it('forgets the refresh token when signed out, so nothing renews', async () => {
  const { account, approve, holder, requests, signin } = setup();
  expectOk(await signin.complete!((await approve()).href));
  await account.signOut();
  await account.renew();
  expect(requests).toHaveLength(1);
  expect(holder.signedIn()).toBe(false);
});

it('retries a refused model call with the renewed access token, with no new approval', async () => {
  const { approve, holder, signin } = setup();
  expectOk(await signin.complete!((await approve()).href));
  const credentials: string[] = [];
  const model: typeof fetch = async (_url, init) => {
    credentials.push(new Headers(init?.headers).get('authorization') ?? '');
    return credentials.length === 1
      ? Response.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, { status: 401 })
      : Response.json({ content: [{ type: 'text', text: 'Answer' }], usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const address = 'https://model.example.test/v1/projects/p/locations/global/publishers/anthropic/models';
  const tiers = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };
  const models = { ...config.models, ...tiers, address, api: 'chat' as const };
  const { service } = modelService({ config: { ...config, models }, fetch: model, token: holder });
  // as the host runs a command: inside a request the holder can wait for a renewal
  const asked = () => holder.withRequest(new AbortController().signal,
    () => withSignInCap(5_000, () => service.complete({ model: 'fast', prompt: 'Keep this prompt' })));
  await expect(asked()).resolves.toBe('Answer');
  expect(credentials).toEqual(['Bearer access-1', 'Bearer access-2']);
  expect(resultValue(await signin.status()).link).toBeUndefined();
});

it('tells the person why Google refused a pasted callback code', async () => {
  const refuse = { error: 'invalid_grant', error_description: 'Malformed auth code.' };
  const { approve, requests, signin } = setup({ codeReply: () => Response.json(refuse, { status: 400 }) });
  const result = await signin.complete!((await approve()).href);
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(result)).toContain('Malformed auth code.');
  expect(JSON.stringify(result)).not.toContain('good-code');
});

it('sends the client secret on the code and on every refresh, and never reports it', async () => {
  const secret = 'installed-app-secret';
  const refuse = () => Response.json({ error: 'invalid_client', error_description: `bad ${secret}` }, { status: 401 });
  const { account, approve, requests, signin } = setup({ clientSecret: secret, refresh: refuse });
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  expect(requests.map((sent) => sent.get('client_secret'))).toEqual([secret, secret]);
  const status = JSON.stringify(await signin.status());
  expect(status).toContain('invalid_client');
  expect(status).not.toContain(secret);
});

it.each([503, 429, 408])('asks again for the same code after HTTP %s, as Google\'s client does', async (status) => {
  const busy = (attempt: number) => (attempt === 1 ? new Response('try later', { status }) : undefined);
  const { approve, holder, requests, signin } = setup({ codeReply: busy });
  expectOk(await signin.complete!((await approve()).href));
  expect(requests.map((sent) => sent.get('code'))).toEqual(['good-code', 'good-code']);
  expect(await holder.get()).toBe('access-1');
});

it('does not ask again for a code Google refused', async () => {
  const refuse = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  const { approve, requests, signin } = setup({ codeReply: refuse });
  expect((await signin.complete!((await approve()).href)).ok).toBe(false);
  expect(requests).toHaveLength(1);
});

it('asks again for the same code after a network failure with no reply, as Google\'s client does', async () => {
  const lost = (attempt: number) => {
    if (attempt === 1) throw new TypeError('fetch failed');
    return undefined;
  };
  const { approve, holder, requests, signin } = setup({ codeReply: lost });
  expectOk(await signin.complete!((await approve()).href));
  expect(requests.map((sent) => sent.get('code'))).toEqual(['good-code', 'good-code']);
  expect(await holder.get()).toBe('access-1');
});

it('keeps what Google said about a code exchange it asks again for', async () => {
  const notes: string[] = [];
  installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
  try {
    const busy = (attempt: number) => (attempt === 1
      ? Response.json({ error: 'backendError', error_description: 'Backend unavailable' }, { status: 503 })
      : undefined);
    const { approve, signin } = setup({ codeReply: busy });
    expectOk(await signin.complete!((await approve()).href));
    expect(notes.join('\n')).toContain('HTTP 503, backendError: Backend unavailable');
    expect(notes.join('\n')).not.toContain('good-code');
  } finally {
    installErrorNotes(undefined);
  }
});

// A service that says whether a retry may help (North's `is_retryable`) is believed over the status (#1662).
const flagged = (status: number, retryable: boolean) => () => Response.json(
  {
    error_type: 'rate_limit_error', message: 'slow down', is_retryable: retryable, request_id: 'req-1',
    trace_id: 'trace-9', error_uri: 'https://example.test/errors/1',
    status_code: 429, details: { retry_after_seconds: 0 },
  }, { status });

it('does not ask again for a code the service says may not be retried, whatever the status', async () => {
  const { approve, requests, signin } = setup({ codeReply: flagged(429, false) });
  expect((await signin.complete!((await approve()).href)).ok).toBe(false);
  expect(requests).toHaveLength(1);
});

it('asks again for a code the service says may be retried, whatever the status', async () => {
  const { approve, requests, signin } = setup({ codeReply: (n) => (n === 1 ? flagged(403, true)() : undefined) });
  expectOk(await signin.complete!((await approve()).href));
  expect(requests).toHaveLength(2);
});

it('ends a renewal the service says may not be retried instead of cycling', async () => {
  const { account, approve, requests, signin } = setup({ refresh: flagged(429, false) });
  expectOk(await signin.complete!((await approve()).href));
  await account.renew();
  await new Promise((done) => setTimeout(done, 400));
  expect(requests.filter((sent) => sent.get('grant_type') === 'refresh_token')).toHaveLength(1);
});

const named = {
  'a Retry-After header': () => new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }),
  'details.retry_after_seconds': () => Response.json(
    { error_type: 'rate_limit_error', is_retryable: true, details: { retry_after_seconds: 1 } }, { status: 429 }),
};
it.each(Object.entries(named))('waits the time the service names in %s before asking for the code again',
  async (_name, busy) => {
    const { approve, requests, signin } = setup({ codeReply: (n) => (n === 1 ? busy() : undefined) });
    const started = Date.now();
    expectOk(await signin.complete!((await approve()).href));
    expect(requests).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
  });

const withScope = (scope?: string) => () => Response.json({
  access_token: 'access-1', token_type: 'Bearer', expires_in: 3599, refresh_token: 'refresh-1',
  ...(scope === undefined ? {} : { scope }),
});

it('refuses a sign-in whose granted scopes lack the one asked for, naming both', async () => {
  const { approve, signin } = setup({ codeReply: withScope('openid email') });
  const result = await signin.complete!((await approve()).href);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain(`openid email`);
  expect(JSON.stringify(result)).toContain(CLOUD);
});

it.each([`openid ${CLOUD}`, undefined])('accepts a code reply whose scope is %s', async (scope) => {
  const { approve, signin } = setup({ codeReply: withScope(scope) });
  expectOk(await signin.complete!((await approve()).href));
});

it('keeps the request id and error type a refusal names, for the person who has to trace it', async () => {
  const { approve, signin } = setup({ codeReply: flagged(429, false) });
  const text = JSON.stringify(await signin.complete!((await approve()).href));
  expect(text).toContain('req-1');
  expect(text).toContain('rate_limit_error');
  expect(text).toContain('trace-9');
  expect(text).toContain('is_retryable=false');
  expect(text).toContain('status_code=429');
  expect(text).toContain('retry_after_seconds');
  expect(text).toContain('https://example.test/errors/1');
});

it('shortens its own doubling wait by the shared random 0 to 25%, but not a wait the service names', () => {
  const none = { headers: new Headers(), read: null } as unknown as Parameters<typeof accountRetryWait>[0];
  const named = { headers: new Headers({ 'retry-after': '2' }), read: null } as unknown as typeof none;
  vi.spyOn(Math, 'random').mockReturnValue(1);
  expect(accountRetryWait(none, 1)).toBe(50 * 2 * 0.75);
  expect(accountRetryWait(named, 1)).toBe(2000);
  vi.restoreAllMocks();
});

it('keeps what a 200 reply that is not JSON said, with the request secrets removed', async () => {
  const proxyPage = () => new Response('offline good-code', { status: 200 });
  const { approve, signin } = setup({ codeReply: proxyPage });
  const result = JSON.stringify(await signin.complete!((await approve()).href));
  expect(result).toContain('not JSON');
  expect(result).not.toContain('good-code');
});
