// @vitest-environment node
// Signing in with a ChatGPT account through the public `SignIn` command (real catalog dispatch), asking the model on
// the plan, renewing at a real expiry from the refresh token, and signing in from the saved session after a restart.
// Stand-ins for the identity and model endpoints; no account (#1739).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { control, type Control } from '../../src/control';
import { hostServices } from '../../src/host/runtime';
import { modelService } from '../../src/desktop/model';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { aiSignIn, chatgptSession } from '../../src/desktop/signin';
import { planServer } from '../backend/chatgptStandIn';
import { browserThat, ISSUER, standIn, tokenReply } from './chatgptStandIn';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const browser = vi.hoisted(() => ({ open: (_url: string) => Promise.resolve() }));
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  shell: { openExternal: (url: string) => browser.open(url) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text).reverse(),
    decryptString: (bytes: Buffer) => Buffer.from(bytes).reverse().toString(),
  },
}));

it('signs in by command, asks the model, renews at expiry, and keeps the session across a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-chatgpt-'));
  const identity = standIn();
  const model = planServer([{ text: 'first answer' }, { text: 'second answer' }]);
  const seen: { url?: URL } = {};
  let opened = 0;
  browser.open = (url) => { opened++; return browserThat(seen)(url); };
  let refreshes = 0;
  identity.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: `renewed-${++refreshes}`, refresh_token: `refresh-r${refreshes}`, expires_in: 3600 } }
    // the first access token lives for one second, so the renewal below happens at a real expiry
    : { body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')!, expiresIn: 1 }) });
  const fetcher: typeof fetch = (url, init) =>
    String(url).startsWith(ISSUER) ? identity.fetch(url, init) : model.fetch(url, init);
  const config: Control = {
    ...control,
    models: { ...control.models, service: 'chatgpt', fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' },
    signIn: { ...control.signIn, sso: true, apiKey: false },
  };
  const options = () => ({
    provider: 'chatgpt' as const, address: '', ssoSite: '', sso: true, apiKey: false, binding: 'chatgpt-1', dir,
    parent: () => null,
    browserSignIn: (io: Parameters<typeof chatgptSignIn>[1]) =>
      chatgptSignIn({ store: chatgptSession(dir), fetch: fetcher, issuer: ISSUER, port: 0 }, io),
  });
  const ask = (holder: ReturnType<typeof aiSignIn>['holder']) => modelService({
    config, token: holder, fetch: fetcher, address: 'https://plan.example.test/v1',
  }).service.complete({ model: 'standard', prompt: 'q' });

  const first = aiSignIn(options());
  let second: ReturnType<typeof aiSignIn> | undefined;
  try {
    const waiting = ask(first.holder);
    await withCatalogHost(async (host) => {
      const session = createCatalogSession(host.active()!.store, { kind: 'outside' });
      try {
        const signedIn = await session.dispatch({ name: 'SignIn', input: { sso: true } });
        expect(signedIn).toMatchObject({ ok: true, value: { kind: 'action' } });
      } finally { session.dispose(); }
    }, undefined, (backend) => ({ ...hostServices(backend), signin: first.service }));
    expect(await waiting).toBe('first answer');
    expect(model.sent.find((c) => c.path === '/v1/responses')!.auth).toBe('Bearer access-1');
    expect(opened).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1400));
    expect(await ask(first.holder)).toBe('second answer');
    expect(model.sent.at(-1)!.auth).toBe('Bearer renewed-1');
    expect(identity.tokenBodies.at(-1)!.get('grant_type')).toBe('refresh_token');
    expect(opened).toBe(1);
    first.close();

    second = aiSignIn(options());
    second.start();
    expect((await second.holder.credential(1000)).token).toBe('renewed-1');
    expect(opened).toBe(1);
    const saved = fs.readFileSync(path.join(dir, 'chatgpt-session.bin'));
    expect(saved.includes('refresh-r1')).toBe(false);
  } finally {
    second?.close();
    first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);
