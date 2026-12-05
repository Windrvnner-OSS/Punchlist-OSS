// @vitest-environment node
// Public account sign-in, model access, expiry and restart, with stand-in identity and model endpoints (#1739).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { modelService } from '../../src/backend/model';
import { tokenHolder } from '../../src/backend/signInToken';
import { control, type Control } from '../../src/control';
import { ok } from '../../src/domain/result';
import { chatgptSession } from '../../src/host/chatgptSession';
import { chatgptSignIn, renewChatgptSignIn } from '../../src/host/chatgptSignIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices } from '../../src/host/runtime';
import { planServer } from '../backend/chatgptStandIn';
import { browserThat, ISSUER, standIn, tokenReply } from './chatgptStandIn';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const crypt = {
  available: () => true,
  encrypt: (text: string) => Buffer.from(text).reverse(),
  decrypt: (bytes: Buffer) => Buffer.from(bytes).reverse().toString(),
};

it('signs in by command, asks the model, renews at expiry, and keeps the session across a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-chatgpt-'));
  const identity = standIn();
  const model = planServer([{ text: 'first answer' }, { text: 'second answer' }]);
  const seen: { url?: URL } = {};
  const openBrowser = vi.fn(browserThat(seen));
  let refreshes = 0;
  identity.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: `renewed-${++refreshes}`, refresh_token: `refresh-r${refreshes}`, expires_in: 3600 } }
    : { body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')!, expiresIn: 1 }) });
  const config: Control = {
    ...control,
    models: { ...control.models, service: 'chatgpt', fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' },
    signIn: { ...control.signIn, sso: true, apiKey: false },
  };
  const host = () => {
    const holder = tokenHolder({ waitMs: 0 });
    const account = { store: chatgptSession(dir, crypt), fetch: identity.fetch, issuer: ISSUER, port: 0 };
    const signin = hostSignIn({
      holder, apiKey: false, openBrowser, validate: async () => ok(undefined),
      browserSignIn: (io) => chatgptSignIn(account, io), renew: (signal) => renewChatgptSignIn(account, signal),
    });
    const { service } = modelService({
      config, token: holder, fetch: model.fetch, address: 'https://plan.example.test/v1',
    });
    return { holder, signin, ask: () => service.complete({ model: 'standard', prompt: 'question' }) };
  };
  const first = host();
  const second = host();
  try {
    await withCatalogHost(async (active) => {
      const catalog = createCatalogSession(active.active()!.store, { kind: 'outside' });
      try {
        const signedIn = await catalog.dispatch({ name: 'SignIn', input: { sso: true } });
        expect(signedIn).toMatchObject({ ok: true, value: { kind: 'action', data: { signedIn: true } } });
      } finally {
        catalog.dispose();
      }
    }, undefined, (backend) => ({ ...hostServices(backend), signin: first.signin }));
    expect(await first.ask()).toBe('first answer');
    expect(model.sent.at(-1)?.auth).toBe('Bearer access-1');

    await vi.waitFor(async () => expect(await first.holder.get()).toBe('renewed-1'), { interval: 50, timeout: 4000 });
    expect(await first.ask()).toBe('second answer');
    expect(model.sent.at(-1)?.auth).toBe('Bearer renewed-1');
    expect(identity.tokenBodies.at(-1)?.get('grant_type')).toBe('refresh_token');
    first.signin.close();

    expect(await second.signin.restore()).toMatchObject({ ok: true });
    expect(await second.holder.get()).toBe('renewed-2');
    expect(identity.tokenBodies.at(-1)?.get('refresh_token')).toBe('refresh-r1');
    expect(openBrowser).toHaveBeenCalledTimes(1);
    const saved = fs.readFileSync(path.join(dir, 'chatgpt-session.bin'));
    expect(saved.includes('refresh-r2')).toBe(false);
    expect(saved.includes('renewed-2')).toBe(false);
  } finally {
    second.signin.close();
    first.signin.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);
