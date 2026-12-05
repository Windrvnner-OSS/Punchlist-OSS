// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { ok } from '../../src/domain/result';
import { hostSignIn } from '../../src/host/hostSignIn';
import { modelService } from '../../src/backend/model';
import { control, type Control } from '../../src/control';
import { chatgptSignIn, renewChatgptSignIn } from '../../src/host/chatgptSignIn';
import { memoryStore, ISSUER, ISSUED, standIn } from './chatgptStandIn';
import { planServer } from '../backend/chatgptStandIn';
import { hostSetup } from '../../src/host/hostSetup';
import { deferred } from '../fixtures/deferred';

const place = { get: async () => ok({ path: null, found: [], suggested: null }), use: async () => ok(undefined) };

it('uses a cached account refresh through the host catalog and shares it with the model connector', async () => {
  const identity = standIn();
  const model = planServer([{ text: 'Answer from the plan' }]);
  const { store } = memoryStore({ hostId: 'host-one', clientId: ISSUED, refreshToken: 'cached-refresh' });
  identity.tokenReplies.push(() => ({
    body: { access_token: 'renewed-1', refresh_token: 'rotated-refresh', expires_in: 3600 },
  }));
  const openBrowser = vi.fn(async () => { throw new Error('Refresh must not open a browser.'); });
  const holder = tokenHolder({ waitMs: 0 });
  const signin = hostSignIn({
    holder, apiKey: false, openBrowser, validate: async () => ok(undefined),
    browserSignIn: (io) => chatgptSignIn({ store, fetch: identity.fetch, issuer: ISSUER }, io),
  });
  const setup = hostSetup({ signin, place });
  const signIn = (input: { status: true } | { sso: true }) =>
    setup({ method: 'catalog.dispatch', payload: { name: 'SignIn', input } });
  expect(await signIn({ status: true })).toMatchObject({
    ok: true, value: { data: { signedIn: false, sso: true, apiKey: false } },
  });
  const result = await signIn({ sso: true });
  expect(result).toMatchObject({ ok: true, value: { data: { signedIn: true } } });
  expect(JSON.stringify(result)).not.toMatch(/renewed-1|rotated-refresh/);
  const config: Control = { ...control, models: { ...control.models, service: 'chatgpt' } };
  const { service } = modelService({
    token: holder, config, fetch: model.fetch, address: 'https://plan.example.test/v1',
  });
  await expect(service.complete({ model: 'standard', prompt: 'Evidence?' })).resolves.toBe('Answer from the plan');
  expect(model.sent.at(-1)?.auth).toBe('Bearer renewed-1');
  expect(identity.tokenBodies.at(-1)?.get('grant_type')).toBe('refresh_token');
  expect(store.read()?.refreshToken).toBe('rotated-refresh');
  expect(openBrowser).not.toHaveBeenCalled();
  signin.close();
});

it('never returns identity-provider diagnostics in an account sign-in failure', async () => {
  const signin = hostSignIn({
    holder: tokenHolder({ waitMs: 0 }), apiKey: false, validate: async () => ok(undefined),
    browserSignIn: async () => { throw new Error('diagnostics might contain a refresh token'); },
  });
  const setup = hostSetup({ signin, place });
  const result = await setup({ method: 'catalog.dispatch', payload: { name: 'SignIn', input: { sso: true } } });
  expect(result).toEqual({ ok: false, error: { kind: 'failed', message: 'Single sign-on did not work.' } });
  signin.close();
});

it('restores a cached account on boot and renews the access token at expiry without browser sign-in', async () => {
  vi.useFakeTimers();
  const identity = standIn();
  const { store } = memoryStore({ hostId: 'host-one', clientId: ISSUED, refreshToken: 'first-refresh' });
  identity.tokenReplies.push(
    () => ({ body: { access_token: 'first-access', refresh_token: 'next-refresh', expires_in: 1 } }),
    () => ({ body: { access_token: 'next-access', refresh_token: 'final-refresh', expires_in: 3600 } }),
  );
  const deps = { store, fetch: identity.fetch, issuer: ISSUER };
  const holder = tokenHolder({ waitMs: 0 });
  const browserSignIn = vi.fn(async () => { throw new Error('Expected a cached account, not a browser.'); });
  const signin = hostSignIn({
    holder, apiKey: false, validate: async () => ok(undefined), browserSignIn,
    renew: (signal) => renewChatgptSignIn(deps, signal),
  });
  try {
    expect(await signin.restore()).toEqual(ok(undefined));
    await expect(holder.get()).resolves.toBe('first-access');
    await vi.advanceTimersByTimeAsync(1100);
    await expect(holder.get()).resolves.toBe('next-access');
    expect(identity.tokenBodies.map((body) => body.get('refresh_token'))).toEqual(['first-refresh', 'next-refresh']);
    expect(browserSignIn).not.toHaveBeenCalled();
  } finally {
    signin.close();
    vi.useRealTimers();
  }
});

it('cancels sign-in when the requesting client disconnects so the next client can sign in', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const opened = deferred<AbortSignal>();
  const signin = hostSignIn({
    holder, apiKey: false, validate: async () => ok(undefined),
    browserSignIn: vi.fn().mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
      opened.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }).mockResolvedValue({ token: 'replacement', kind: 'sso' }),
  });
  const setup = hostSetup({ signin, place });
  const request = { method: 'catalog.dispatch' as const, payload: { name: 'SignIn', input: { sso: true } } };
  const controller = new AbortController();
  const login = setup(request, controller.signal);
  const signal = await opened.promise;
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await login).toMatchObject({ ok: false });
  expect(await setup(request)).toMatchObject({ ok: true, value: { data: { signedIn: true } } });
  expect(await holder.get()).toBe('replacement');
  signin.close();
});

