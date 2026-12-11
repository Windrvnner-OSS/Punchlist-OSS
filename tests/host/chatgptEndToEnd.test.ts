// @vitest-environment node
// Public account sign-in, model access, expiry and restart, with stand-in endpoints (#1875).
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { modelService } from '../../src/backend/model';
import { tokenHolder } from '../../src/backend/signInToken';
import { control, type Control } from '../../src/control';
import { ok, resultValue } from '../../src/domain/result';
import { chatgptHost } from '../../src/host/chatgptHostSignIn';
import type { AccountHost } from '../../src/host/accountHost';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices } from '../../src/host/runtime';
import { fileSession } from '../../src/host/chatgptSession';
import { planServer } from '../backend/chatgptStandIn';
import { ISSUED, ISSUER, standIn, tokenReply } from './chatgptStandIn';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true });
}, processTimeout);

function setup() {
  // the holder's clock: the first token lasts ten minutes, and `lapse` moves the clock past that without waiting
  let skewMs = 0;
  const now = () => Date.now() + skewMs;
  const lapse = () => { skewMs = 20 * 60_000; };
  const identity = standIn();
  const model = planServer([{ text: 'first answer' }, { text: 'second answer' }]);
  let approval: URL;
  identity.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: 'renewed-1', refresh_token: 'rotated-refresh', expires_in: 3600 } }
    : { body: tokenReply({ nonce: approval.searchParams.get('nonce')!, expiresIn: 600 }) });
  const config: Control = {
    ...control,
    models: { ...control.models, service: 'chatgpt', fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' },
    signIn: { ...control.signIn, sso: true, apiKey: false },
  };

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-e2e-'));
  folders.push(folder);
  const sessionFile = path.join(folder, 'account-session.json');

  function host() {
    let account: AccountHost;
    const holder = tokenHolder({ waitMs: 0, now, needed: () => { void account.renew(); } });
    account = chatgptHost({ holder, store: fileSession(sessionFile), fetch: identity.fetch, issuer: ISSUER, port: 0 });
    const signin = hostSignIn({ holder, account, apiKey: false, validate: async () => ok(undefined) });
    const { service } = modelService({
      config, token: holder, fetch: model.fetch, address: 'https://plan.example.test/v1',
    });
    // a request enters through the host the way a command does, so it can wait for a renewal
    const ask = () => holder.withRequest(
      new AbortController().signal, () => service.complete({ model: 'standard', prompt: 'question' }),
    );
    return { holder, signin, account, ask };
  }

  function approved(link: string) {
    approval = new URL(link);
    const callback = new URL(approval.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({
      state: approval.searchParams.get('state')!, code: 'approved-code', client_id: ISSUED,
    }).toString();
    return callback.href;
  }
  return { identity, model, host, approved, lapse };
}

async function finishInSecondClient(signin: ReturnType<typeof hostSignIn>, approved: (link: string) => string) {
  await withCatalogHost(async (active) => {
    const store = active.active()!.store;
    const first = createCatalogSession(store);
    let link: string;
    try {
      const pending = resultValue(await first.dispatch({ name: 'SignIn', input: { sso: true } }));
      expect(pending).toMatchObject({ kind: 'action', data: { signedIn: false, link: expect.any(String) } });
      link = (pending as { data: { link: string } }).data.link;
    } finally {
      first.dispose();
    }
    const second = createCatalogSession(store);
    try {
      const signedIn = await second.dispatch({ name: 'SignIn', input: { callback: approved(link) } });
      expect(signedIn).toMatchObject({ ok: true, value: { kind: 'action', data: { signedIn: true } } });
      expect(JSON.stringify(signedIn)).not.toMatch(/access-1|refresh-1|approved-code/);
    } finally {
      second.dispose();
    }
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
}

it('signs in by command, asks, renews at expiry, and signs in again after a restart from the saved one', async () => {
  const { identity, model, host, approved, lapse } = setup();
  const first = host();
  try {
    await finishInSecondClient(first.signin, approved);
    expect(await first.ask()).toBe('first answer');
    expect(model.sent.at(-1)?.auth).toBe('Bearer access-1');

    lapse();
    await vi.waitFor(async () => expect(await first.holder.get()).toBe('renewed-1'), { interval: 50, timeout: 4000 });
    expect(await first.ask()).toBe('second answer');
    expect(model.sent.at(-1)?.auth).toBe('Bearer renewed-1');
    expect(identity.tokenBodies.at(-1)?.get('grant_type')).toBe('refresh_token');
    expect(identity.tokenBodies.at(-1)?.get('refresh_token')).toBe('refresh-1');
  } finally {
    first.signin.close();
  }

  const restarted = host();
  try {
    // the saved sign-in counts at once, and the first request waits for its renewal
    expect(resultValue(await restarted.signin.status())).toMatchObject({ signedIn: true });
    await restarted.ask();
    expect(model.sent.at(-1)?.auth).toBe('Bearer renewed-1');
    expect(identity.tokenBodies.at(-1)?.get('grant_type')).toBe('refresh_token');
    expect(identity.tokenBodies.at(-1)?.get('refresh_token')).toBe('rotated-refresh');
  } finally {
    restarted.signin.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
