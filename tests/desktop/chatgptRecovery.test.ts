// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { SIGN_IN_WAIT_MS } from '../../src/desktop/oauth';
import { aiSignIn } from '../../src/desktop/signin';
import { chatgptHost } from '../../src/host/chatgptHostSignIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ISSUED, ISSUER, memoryStore } from './chatgptStandIn';

const browser = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('electron', () => ({
  shell: { openExternal: browser },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (bytes: Buffer) => bytes.toString(),
  },
}));
vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { limits, timings } = real.control;
  return {
    ...real,
    control: { ...real.control, limits: { ...limits, aiRetries: 0 }, timings: { ...timings, aiRetryWait: 100 } },
  };
});

const cleanup: (() => void)[] = [];
beforeEach(() => {
  browser.mockClear();
  vi.useFakeTimers();
});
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

function desktop(provider: 'chatgpt' | 'gateway' = 'chatgpt', expiresInMs = -1) {
  const source = identity();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = { token: 'saved', kind: 'sso', expiresAt: Date.now() + expiresInMs };
  fs.writeFileSync(path.join(dir, `${provider}-token.bin`), 'punchlist-credential-v1\n' + JSON.stringify(saved));
  const desktop = aiSignIn({
    provider, dir, parent: () => null, address: '', ssoSite: '', sso: true, apiKey: provider === 'gateway',
    browserSignIn: (io) => chatgptSignIn(source.deps, io),
  });
  cleanup.push(desktop.close);
  return { ...source, ...desktop, status: async () => resultValue(await desktop.service.status()) };
}

function headless() {
  const source = identity();
  const holder = tokenHolder({ waitMs: 0, needed: () => { void host.renew(); } });
  const host = chatgptHost({ ...source.deps, holder });
  cleanup.push(host.close);
  const service = hostSignIn({ chatgpt: host, holder, validate: async () => ({ ok: true, value: undefined }) });
  return { ...source, ...host, holder, service, status: async () => resultValue(await service.status()) };
}

it('recovers an expired desktop session that started offline without a model call or a browser', async () => {
  const t = desktop();
  t.mode('offline');
  t.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.forms).toHaveLength(1);
  expect(await t.status()).toMatchObject({ signedIn: false });
  expect((await t.status()).problem).toBeUndefined();
  expect(t.deps.store.read()?.refreshToken).toBe('refresh-0');
  t.mode('ready');
  await vi.advanceTimersByTimeAsync(99);
  expect(t.forms).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.holder.signedIn()).toBe(true);
  expect(await t.holder.get()).toBe('fresh');
  expect(browser).not.toHaveBeenCalled();
});

it('recovers a desktop renewal when its response body hangs until the exchange deadline', async () => {
  const t = desktop();
  t.mode('hung');
  t.start();
  await vi.advanceTimersByTimeAsync(SIGN_IN_WAIT_MS);
  expect(t.forms).toHaveLength(1);
  expect((await t.status()).problem).toBeUndefined();
  t.mode('ready');
  await vi.advanceTimersByTimeAsync(100);
  expect(t.forms).toHaveLength(2);
  expect(t.holder.signedIn()).toBe(true);
});

it('recovers the desktop at expiry and keeps model calls waiting for the scheduled attempt', async () => {
  const t = desktop('chatgpt', 1000);
  t.start();
  expect(await t.holder.get()).toBe('saved');
  t.mode('busy');
  await vi.advanceTimersByTimeAsync(1100);
  expect(t.forms).toHaveLength(1);
  expect((await t.status()).problem).toBeUndefined();
  t.mode('ready');
  const waiting = t.holder.get();
  expect(t.holder.waiting()).toBe(true);
  await vi.advanceTimersByTimeAsync(99);
  expect(t.forms).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.forms).toHaveLength(2);
  expect(await waiting).toBe('fresh');
  expect(browser).not.toHaveBeenCalled();
});

it('recovers the host at expiry and does not let model calls bypass the scheduled wait', async () => {
  const t = headless();
  t.lifetime(1);
  await t.start();
  expect(t.holder.signedIn()).toBe(true);
  t.mode('busy');
  await vi.advanceTimersByTimeAsync(1100);
  expect(t.forms).toHaveLength(2);
  expect((await t.status()).problem).toBeUndefined();
  expect((await t.status()).link).toBeUndefined();
  expect(t.deps.store.read()?.refreshToken).toBe('next-refresh');
  t.mode('ready');
  t.lifetime(3600);
  await expect(t.holder.get()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(99);
  expect(t.forms).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.holder.signedIn()).toBe(true);
  expect(t.forms).toHaveLength(3);
});

it.each([['desktop', desktop], ['host', headless]] as const)(
  'stops a scheduled %s renewal on close', async (_kind, setup) => {
    const t = setup();
    t.mode('offline');
    await t.start();
    await vi.advanceTimersByTimeAsync(0);
    expect((await t.status()).problem).toBeUndefined();
    expect(t.forms).toHaveLength(1);
    t.close();
    t.mode('ready');
    await vi.advanceTimersByTimeAsync(100);
    expect(t.forms).toHaveLength(1);
  },
);

it.each([['desktop', desktop], ['host', headless]] as const)(
  'replaces a scheduled %s renewal when single sign-on starts explicitly', async (_kind, setup) => {
    const t = setup();
    t.mode('offline');
    await t.start();
    await vi.advanceTimersByTimeAsync(0);
    expect((await t.status()).problem).toBeUndefined();
    t.mode('ready');
    expect((await t.service.signIn()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.forms).toHaveLength(2);
    expect(t.holder.signedIn()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.forms).toHaveLength(2);
  },
);

it('discards a scheduled browser renewal when the shared desktop prompt accepts a pasted key', async () => {
  const t = desktop('gateway');
  t.mode('offline');
  t.start();
  await vi.advanceTimersByTimeAsync(0);
  expect((await t.status()).problem).toBeUndefined();
  expect((await t.service.paste('replacement-key')).ok).toBe(true);
  t.mode('ready');
  await vi.advanceTimersByTimeAsync(100);
  expect(await t.holder.get()).toBe('replacement-key');
  expect(t.forms).toHaveLength(1);
  expect(browser).not.toHaveBeenCalled();
});
