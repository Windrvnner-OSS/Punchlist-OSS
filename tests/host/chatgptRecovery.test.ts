// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import { SIGN_IN_WAIT_MS } from '../../src/host/oauth';
import { chatgptHost } from '../../src/host/chatgptHostSignIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ISSUED, ISSUER, memoryStore } from './chatgptStandIn';

vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { limits, timings } = real.control;
  return {
    ...real,
    control: { ...real.control, limits: { ...limits, aiRetries: 0 }, timings: { ...timings, aiRetryWait: 100, modelWait: 50 } },
  };
});

const cleanup: (() => void)[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
});

function identity() {
  const { store } = memoryStore({ hostId: 'urn:uuid:x', clientId: ISSUED, refreshToken: 'refresh-0' });
  const forms: URLSearchParams[] = [];
  let mode: 'offline' | 'busy' | 'ready' | 'hung' = 'ready';
  let expiresIn = 3600;
  const fetcher: typeof fetch = async (_url, init) => {
    forms.push(new URLSearchParams(String(init?.body)));
    if (mode === 'offline') throw new TypeError('fetch failed');
    if (mode === 'busy') return Response.json({ error: 'invalid_grant' }, { status: 503 });
    if (mode === 'hung') {
      const signal = init!.signal!;
      return new Response(new ReadableStream({
        start(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
        },
      }));
    }
    return Response.json({ access_token: 'fresh', refresh_token: 'next-refresh', expires_in: expiresIn });
  };
  return {
    deps: { store, fetch: fetcher, issuer: ISSUER, port: 0 }, forms,
    mode: (value: typeof mode) => { mode = value; },
    lifetime: (seconds: number) => { expiresIn = seconds; },
  };
}

function setup() {
  const source = identity();
  const holder = tokenHolder({ waitMs: 0, needed: () => { void host.renew(); } });
  const host = chatgptHost({ ...source.deps, holder });
  cleanup.push(host.close);
  const service = hostSignIn({ account: host, holder, validate: async () => ({ ok: true, value: undefined }) });
  return { ...source, ...host, holder, service, status: async () => resultValue(await service.status()) };
}

it('recovers an account renewal that started offline without a model call or a browser', async () => {
  const testHost = setup();
  testHost.mode('offline');
  await testHost.renew();
  await vi.advanceTimersByTimeAsync(0);
  expect(testHost.forms).toHaveLength(1);
  // the saved sign-in is still being renewed, so the person is signed in and the app is not read-only
  expect(await testHost.status()).toMatchObject({ signedIn: true });
  expect((await testHost.status()).problem).toBeUndefined();
  expect(testHost.deps.store.read()?.refreshToken).toBe('refresh-0');
  testHost.mode('ready');
  await vi.advanceTimersByTimeAsync(99);
  expect(testHost.forms).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(testHost.holder.signedIn()).toBe(true);
  expect(await testHost.holder.get()).toBe('fresh');
  expect((await testHost.status()).link).toBeUndefined();
});

it('recovers a host renewal when its response body hangs until the exchange deadline', async () => {
  const testHost = setup();
  testHost.mode('hung');
  const pending = testHost.renew();
  await vi.advanceTimersByTimeAsync(SIGN_IN_WAIT_MS);
  await pending;
  expect(testHost.forms).toHaveLength(1);
  expect((await testHost.status()).problem).toBeUndefined();
  testHost.mode('ready');
  await vi.advanceTimersByTimeAsync(100);
  expect(testHost.forms).toHaveLength(2);
  expect(testHost.holder.signedIn()).toBe(true);
});

it('recovers a host renewal that outlasts the foreground service wait', async () => {
  // AbortSignal.timeout is a native timer, so this one runs on real time with a shortened wait.
  vi.useRealTimers();
  const testHost = setup();
  testHost.mode('hung');
  await testHost.renew();
  expect(testHost.forms).toHaveLength(1);
  expect((await testHost.status()).problem).toBeUndefined();
  testHost.mode('ready');
  await vi.waitFor(() => expect(testHost.holder.signedIn()).toBe(true), { timeout: 2000 });
  expect(testHost.forms).toHaveLength(2);
});

it('recovers the host at expiry and does not let model calls bypass the scheduled wait', async () => {
  const testHost = setup();
  testHost.lifetime(1);
  await testHost.start();
  expect(testHost.holder.signedIn()).toBe(true);
  testHost.mode('busy');
  await vi.advanceTimersByTimeAsync(1100);
  expect(testHost.forms).toHaveLength(2);
  expect((await testHost.status()).problem).toBeUndefined();
  expect((await testHost.status()).link).toBeUndefined();
  expect(testHost.deps.store.read()?.refreshToken).toBe('next-refresh');
  testHost.mode('ready');
  testHost.lifetime(3600);
  await expect(testHost.holder.get()).rejects.toMatchObject({ code: 'unreachable', signedOut: true });
  await vi.advanceTimersByTimeAsync(99);
  expect(testHost.forms).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(testHost.holder.signedIn()).toBe(true);
  expect(testHost.forms).toHaveLength(3);
});

it('stops a scheduled host renewal on close', async () => {
  const testHost = setup();
  testHost.mode('offline');
  await testHost.renew();
  expect((await testHost.status()).problem).toBeUndefined();
  expect(testHost.forms).toHaveLength(1);
  testHost.close();
  testHost.mode('ready');
  await vi.advanceTimersByTimeAsync(100);
  expect(testHost.forms).toHaveLength(1);
});

it('replaces a scheduled host renewal when single sign-on starts explicitly', async () => {
  const testHost = setup();
  testHost.mode('offline');
  await testHost.renew();
  expect((await testHost.status()).problem).toBeUndefined();
  testHost.mode('ready');
  expectOk(await testHost.service.signIn());
  expect(testHost.forms).toHaveLength(2);
  expect(testHost.holder.signedIn()).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(testHost.forms).toHaveLength(2);
});
