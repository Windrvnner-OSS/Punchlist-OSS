// @vitest-environment node
// The ChatGPT account sign-in saved on this PC: it survives a host restart, and signing out removes it (#1739).
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import type { AccountHost } from '../../src/host/accountHost';
import { chatgptHost } from '../../src/host/chatgptHostSignIn';
import { replaceFile } from '../../src/backend/temporaryFile.mjs';
import { fileSession } from '../../src/host/chatgptSession';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ISSUED, ISSUER, memoryStore, standIn } from './chatgptStandIn';
import { standInForLoopback } from './oauthStandIn';
import { noted } from '../../src/ports/errorNotes';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const saved = { hostId: 'urn:uuid:test', clientId: ISSUED, refreshToken: 'saved-refresh' };
let folder: string;
const open: AccountHost[] = [];
const validate = async () => ({ ok: true as const, value: undefined });
const file = () => path.join(folder, 'account-session.json');
const onDisk = () => JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, string>;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-sign-in-'));
  standInForLoopback();
});
afterEach(() => {
  for (const host of open.splice(0)) host.close();
  fs.rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** a host as one run of the program makes it, on the session file of this PC */
function startHost(gate?: Promise<void>, store = fileSession(file())) {
  const identity = standIn();
  identity.tokenReplies.push(() => ({
    body: { access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600 },
  }));
  const fetcher: typeof fetch = async (url, init) => {
    if (gate && String(url).endsWith('/oauth/token')) await gate;
    return identity.fetch(url, init);
  };
  const holder = tokenHolder({ waitMs: 0 });
  const host = chatgptHost({ holder, store, fetch: fetcher, issuer: ISSUER, port: 0 });
  open.push(host);
  const signin = hostSignIn({ holder, account: host, apiKey: true, validate });
  const status = async () => resultValue(await signin.status());
  return { identity, holder, host, signin, status };
}

describe('a saved account sign-in', () => {
  it('renews at start from the saved refresh token with no browser, and saves the rotated one', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, holder, host, status } = startHost();
    await host.renew();
    expect(await holder.get()).toBe('access-2');
    expect(identity.tokenBodies.map((body) => body.get('refresh_token'))).toEqual(['saved-refresh']);
    expect((await status()).link).toBeUndefined();
    expect(onDisk()).toEqual({ ...saved, refreshToken: 'refresh-2' });
  });

  it('counts as signed in at once, and lets a request wait for the first renewal', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    let release!: () => void;
    const { holder, host, status } = startHost(new Promise<void>((resolve) => { release = resolve; }));
    expect(await status()).toMatchObject({ signedIn: true });
    const arrived = holder.withRequest(new AbortController().signal, () => holder.get());
    const renewing = host.renew();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(holder.waiting()).toBe(true);
    release();
    await renewing;
    await expect(arrived).resolves.toBe('access-2');
    expect(await status()).toMatchObject({ signedIn: true });
  });

  it('is kept when the host stops, so the next run still has it', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { host } = startHost();
    host.close();
    // the removal on sign-out waits behind a running renewal, so give a wrongly queued one time to land
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onDisk()).toEqual(saved);
    expect(fileSession(file()).read()?.refreshToken).toBe('saved-refresh');
  });

  it('starts a new browser sign-in with its link when the saved token is spent', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, host, status } = startHost();
    identity.tokenReplies.unshift(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    await host.renew();
    expect((await status()).link).toBeDefined();
    // no usable or saved token remains, so the person is not shown as signed in while the approval is pending
    expect((await status()).signedIn).toBe(false);
    expect(onDisk()).toEqual({ hostId: saved.hostId, clientId: ISSUED });
  });

  it('lets a request waiting for the renewal fail as signed out once the saved token is spent and a link is shown', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, holder, host } = startHost();
    identity.tokenReplies.unshift(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const waiting = holder.withRequest(new AbortController().signal, () => holder.get());
    const outcome = waiting.then(
      () => 'got a token',
      (error) => {
        noted(error, 'a sign-in that ends');
        return 'signed out';
      },
    );
    await host.renew();
    const early = await Promise.race([outcome, new Promise((r) => setTimeout(() => r('still waiting'), 200))]);
    expect(early).toBe('signed out');
  });

  it('goes on renewing when removing it fails while the first renewal is still running', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    let release!: () => void;
    const failing = fileSession(file(), (target, text, options) => {
      // only the removal fails; the rotated refresh token still saves
      if (!String(text).includes('refreshToken')) throw new Error('disk is read-only');
      return replaceFile(target, text, options);
    });
    const { holder, host, signin } = startHost(new Promise<void>((resolve) => { release = resolve; }), failing);
    void host.renew();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const signedOut = signin.signOut!();
    release();
    expect((await signedOut).ok).toBe(false);
    const arrived = holder.withRequest(new AbortController().signal, () => holder.get());
    await expect(arrived).resolves.toBe('access-2');
  });

  it('is removed by signing out, keeping this PC\'s registration, and signing out again is fine', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { holder, host, signin, status } = startHost();
    await host.renew();
    expect(await holder.get()).toBe('access-2');
    expectOk(await signin.signOut!());
    expect((await status()).signedIn).toBe(false);
    expect(onDisk()).toEqual({ hostId: saved.hostId, clientId: ISSUED });
    expectOk(await signin.signOut!());
  });

  it('revokes the refresh token at the revocation endpoint when signing out', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, host, signin } = startHost();
    await host.renew();
    expectOk(await signin.signOut!());
    expect(identity.revokeBodies.map((body) => Object.fromEntries(body))).toEqual([
      { token: 'refresh-2', token_type_hint: 'refresh_token', client_id: ISSUED },
    ]);
  });

  it('still signs out when revocation is not confirmed, and says so with the service\'s words', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, host, signin, status } = startHost();
    await host.renew();
    identity.revokeStatus.code = 500;
    expectOk(await signin.signOut!());
    expect(onDisk()).toEqual({ hostId: saved.hostId, clientId: ISSUED });
    expect((await status()).problem).toContain('Disconnect Punchlist in the account');
    expectOk(await signin.signIn());
    expect((await status()).problem).toBeUndefined();
  });

  it('never puts the refresh token in the note about a revocation the service answered with a 5xx', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { identity, host, signin, status } = startHost();
    await host.renew();
    identity.revokeStatus.code = 500;
    identity.revokeEchoesToken = true;
    expectOk(await signin.signOut!());
    const problem = (await status()).problem ?? '';
    expect(problem).toContain('did not confirm revoking');
    expect(problem).not.toContain('refresh-2');
  });

  it('is removed by pasting an API key, which replaces the account', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    const { signin } = startHost();
    expectOk(await signin.paste('sk-key'));
    expect(onDisk()).toEqual({ hostId: saved.hostId, clientId: ISSUED });
  });

  it('has saved a renewal that was still running when the host stopped once the session turn is idle', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    let release!: () => void;
    const { host } = startHost(new Promise<void>((resolve) => { release = resolve; }));
    const store = fileSession(file());
    const renewing = host.renew();
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.close();
    expect(onDisk().refreshToken).toBe('saved-refresh');
    release();
    await renewing.catch((error) => noted(error, 'a failure this test lets happen'));
    expect(onDisk().refreshToken).toBe('refresh-2');
    expect(store.read()?.refreshToken).toBe('refresh-2');
  });

  it('is not brought back by a renewal that was still running when the person signed out', async () => {
    fs.writeFileSync(file(), JSON.stringify(saved));
    let release!: () => void;
    const { host, signin } = startHost(new Promise<void>((resolve) => { release = resolve; }));
    const renewing = host.renew();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const signedOut = signin.signOut!();
    release();
    await renewing.catch((error) => noted(error, 'a failure this test lets happen'));
    expectOk(await signedOut);
    expect(onDisk().refreshToken).toBeUndefined();
  });

  it('does not apply a pasted key, and says why, when the saved sign-in cannot be replaced', async () => {
    const { store } = memoryStore(saved);
    const holder = tokenHolder({ waitMs: 0 });
    const account = chatgptHost({ holder, store, fetch: standIn().fetch, issuer: ISSUER, port: 0 });
    open.push(account);
    const signin = hostSignIn({ holder, account, apiKey: true, validate });
    store.fail = true;
    const pasted = await signin.paste('sk-key');
    expect(pasted).toMatchObject({
      ok: false, error: { message: expect.stringContaining('The saved sign-in could not be replaced: ') },
    });
    expect(holder.signedIn()).toBe(false);
  });

  it('keeps renewing the account when its saved sign-in could not be removed', async () => {
    const { store } = memoryStore(saved);
    const write = store.write.bind(store);
    store.write = (session) => {
      if (!session.refreshToken) throw new Error('locked');
      write(session);
    };
    const identity = standIn();
    identity.tokenReplies.push((body) => ({
      body: { access_token: `access-${body.get('refresh_token')}`, refresh_token: 'next', expires_in: 1 },
    }));
    const holder = tokenHolder({ waitMs: 0 });
    const account = chatgptHost({ holder, store, fetch: identity.fetch, issuer: ISSUER, port: 0 });
    open.push(account);
    const signin = hostSignIn({ holder, account, apiKey: true, validate });
    await account.renew();
    expect((await signin.paste('sk-key')).ok).toBe(false);
    await vi.waitFor(() => expect(identity.tokenBodies.length).toBeGreaterThan(1), { timeout: 4000, interval: 100 });
  });

  it('says so when the saved sign-in cannot be removed, and keeps the person signed in', async () => {
    const { store } = memoryStore(saved);
    const holder = tokenHolder({ waitMs: 0 });
    holder.set('access-1');
    const account = chatgptHost({ holder, store, fetch: standIn().fetch, issuer: ISSUER, port: 0 });
    open.push(account);
    const signin = hostSignIn({ holder, account, apiKey: true, validate });
    store.fail = true;
    expect((await signin.signOut!()).ok).toBe(false);
    expect(store.read()?.refreshToken).toBe('saved-refresh');
    expect(holder.signedIn()).toBe(true);
  });
});

describe('signing out of a sign-in that is not saved', () => {
  it('drops a pasted key held by a host with no account', async () => {
    const holder = tokenHolder({ waitMs: 0 });
    const signin = hostSignIn({ holder, apiKey: true, validate });
    expectOk(await signin.paste('sk-key'));
    expect(holder.signedIn()).toBe(true);
    expectOk(await signin.signOut!());
    expect(holder.signedIn()).toBe(false);
  });
});
