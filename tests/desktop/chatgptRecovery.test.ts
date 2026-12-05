// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { SIGN_IN_WAIT_MS } from '../../src/desktop/oauth';
import { aiSignIn } from '../../src/desktop/signin';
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

function desktop(provider: 'chatgpt' | 'gateway' = 'chatgpt') {
  const source = identity();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The desktop has signed in before, but the persisted access credential is now expired.
  const expired = { token: 'expired', kind: 'sso', expiresAt: Date.now() - 1 };
  fs.writeFileSync(path.join(dir, `${provider}-token.bin`), 'punchlist-credential-v1\n' + JSON.stringify(expired));
  const desktop = aiSignIn({
    provider, dir, parent: () => null, address: '', ssoSite: '', sso: true, apiKey: provider === 'gateway',
    browserSignIn: (io) => chatgptSignIn(source.deps, io),
  });
  cleanup.push(desktop.close);
  return { ...source, ...desktop, status: async () => resultValue(await desktop.service.status()) };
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
