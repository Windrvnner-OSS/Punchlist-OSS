// @vitest-environment node
// Signing in with a ChatGPT account through the app's own sign-in (the `SignIn` command's service), then asking the
// model on the plan, then renewing from the refresh token after a restart. Stand-ins for the identity and model
// endpoints; no account (#1739).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { control, type Control } from '../../src/control';
import { modelService } from '../../src/desktop/model';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { aiSignIn, chatgptSession } from '../../src/desktop/signin';
import { planServer } from '../backend/chatgptStandIn';
import { browserThat, ISSUER, standIn, tokenReply } from './chatgptStandIn';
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

it('signs in, asks the model on the plan, and renews after a restart without the browser', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-chatgpt-'));
  const identity = standIn();
  const model = planServer([{ text: 'first answer' }, { text: 'second answer' }]);
  const seen: { url?: URL } = {};
  let opened = 0;
  browser.open = (url) => { opened++; return browserThat(seen)(url); };
  let refreshes = 0;
  identity.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: `renewed-${++refreshes}`, refresh_token: `refresh-r${refreshes}`, expires_in: 3600 } }
    : { body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')! }) });
  const fetcher: typeof fetch = (url, init) =>
    String(url).startsWith(ISSUER) ? identity.fetch(url, init) : model.fetch(url, init);
  const config: Control = {
    ...control, models: { ...control.models, service: 'chatgpt' }, signIn: { sso: true, apiKey: false },
    chatgpt: {
      address: 'https://plan.example.test/v1', fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large',
    },
  };
  const options = () => ({
    provider: 'chatgpt' as const, address: '', ssoSite: '', sso: true, apiKey: false, binding: 'chatgpt-1', dir,
    parent: () => null,
    browserSignIn: (io: Parameters<typeof chatgptSignIn>[1]) =>
      chatgptSignIn({ store: chatgptSession(dir), fetch: fetcher, issuer: ISSUER, port: 0 }, io),
  });
  const ask = (holder: ReturnType<typeof aiSignIn>['holder']) =>
    modelService({ config, token: holder, fetch: fetcher }).service.complete({ model: 'standard', prompt: 'q' });

  const first = aiSignIn(options());
  let second: ReturnType<typeof aiSignIn> | undefined;
  try {
    const waiting = ask(first.holder);
    expect(await first.service.signIn()).toMatchObject({ ok: true });
    expect(await waiting).toBe('first answer');
    expect(model.sent.find((c) => c.path === '/v1/responses')!.auth).toBe('Bearer access-1');
    expect(opened).toBe(1);
    first.close();

    second = aiSignIn(options());
    second.start();
    const token = (await second.holder.credential(1000)).token;
    expect(token).toBe('access-1');
    second.holder.refused(token);
    expect(await ask(second.holder)).toBe('second answer');
    expect(opened).toBe(1);
    expect(identity.tokenBodies.at(-1)!.get('grant_type')).toBe('refresh_token');
    expect(model.sent.at(-1)!.auth).toBe('Bearer renewed-1');
    expect(fs.readFileSync(path.join(dir, 'chatgpt-session.bin')).includes('refresh-1')).toBe(false);
  } finally {
    second?.close();
    first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);
