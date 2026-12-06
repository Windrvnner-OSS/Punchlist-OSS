// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileSession } from '../../src/host/chatgptSession';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';
import { standInForLoopback } from './oauthStandIn';

describe('file session', () => {
  const session = { hostId: 'urn:uuid:test', clientId: 'oaiapp_test', refreshToken: 'test-refresh' };
  let folder: string;
  beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'session-')); });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = () => path.join(folder, 'nested', 'chatgpt-session.json');

  it('is read back by a new store on the same file, as after a host restart', () => {
    fileSession(file()).write(session);
    expect(fileSession(file()).read()).toEqual(session);
  });

  it.skipIf(process.platform === 'win32')('keeps the file for its owner only', () => {
    fileSession(file()).write(session);
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('leaves no working files beside the saved one', () => {
    const store = fileSession(file());
    store.write(session);
    store.write({ ...session, refreshToken: 'next' });
    expect(fs.readdirSync(path.dirname(file()))).toEqual(['chatgpt-session.json']);
  });

  it('reads nothing when there is no file, and clearing twice is fine', () => {
    const store = fileSession(file());
    expect(store.read()).toBeUndefined();
    store.write(session);
    store.clear();
    store.clear();
    expect(fileSession(file()).read()).toBeUndefined();
  });

  it.each(['', 'not json', '{}', '{"hostId":5}', '{"hostId":"urn:uuid:x","refreshToken":7}'])(
    'treats an unusable file (%j) as signed out and replaces it on the next write', (content) => {
      fs.mkdirSync(path.dirname(file()));
      fs.writeFileSync(file(), content);
      const store = fileSession(file());
      expect(store.read()).toBeUndefined();
      store.write(session);
      expect(fileSession(file()).read()).toEqual(session);
    });

  it('keeps only the three session fields', () => {
    fs.mkdirSync(path.dirname(file()));
    fs.writeFileSync(file(), JSON.stringify({ ...session, extra: 'x' }));
    expect(fileSession(file()).read()).toEqual(session);
  });

  it('refuses a write it cannot save, but the running host keeps the session in memory', () => {
    fs.writeFileSync(path.join(folder, 'nested'), 'a file where the folder should be');
    const store = fileSession(file());
    expect(() => store.write(session)).toThrow();
    expect(store.read()).toEqual(session);
    expect(fileSession(file()).read()).toBeUndefined();
  });

  it('does not put the saved tokens in a write error', () => {
    fs.writeFileSync(path.join(folder, 'nested'), 'blocked');
    expect(() => fileSession(file()).write(session)).toThrow(/^(?!.*test-refresh)/s);
  });
});

describe('account session after pasted approval', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(spent: boolean) {
    standInForLoopback();
    const { store } = memoryStore();
    const identity = standIn();
    const controller = new AbortController();
    if (spent) {
      store.write({ hostId: 'urn:uuid:test', clientId: ISSUED, refreshToken: 'spent' });
      identity.tokenReplies.push(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    }
    let paste!: (address: string) => boolean;
    const run = (fetcher = identity.fetch) => chatgptSignIn({ store, fetch: fetcher, issuer: ISSUER, port: 0 }, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      pasted: (submit) => { paste = submit; },
      async openBrowser(address) {
        const link = new URL(address);
        if (spent) expect(store.read()).toEqual({ hostId: 'urn:uuid:test', clientId: ISSUED });
        identity.tokenReplies.push(() => ({ body: tokenReply({ nonce: link.searchParams.get('nonce')! }) }));
        const callback = new URL(link.searchParams.get('redirect_uri')!);
        callback.search = new URLSearchParams({
          state: link.searchParams.get('state')!, code: 'authorization-code', client_id: ISSUED,
        }).toString();
        expect(paste(callback.href)).toBe(true);
      },
    });
    return { store, identity, controller, run };
  }

  it.each([false, true])('stores only refresh credentials after pasted approval (spent refresh: %s)', async (spent) => {
    const { store, identity, run } = setup(spent);
    expect((await run()).token).toBe('access-1');
    expect(identity.tokenBodies.map((body) => body.get('grant_type')))
      .toEqual(spent ? ['refresh_token', 'authorization_code'] : ['authorization_code']);
    const kept = store.read()!;
    expect(Object.keys(kept).sort()).toEqual(['clientId', 'hostId', 'refreshToken']);
    expect(kept).toEqual({ hostId: expect.stringMatching(/^urn:uuid:/), clientId: ISSUED, refreshToken: 'refresh-1' });
  });

  it('discards a browser credential when its attempt is cancelled during ID token verification', async () => {
    const { store, identity, controller, run } = setup(false);
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url) === `${ISSUER}/jwks`) controller.abort();
      return identity.fetch(url, init);
    };
    await expect(run(fetcher)).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.read()).toStrictEqual({ hostId: expect.stringMatching(/^urn:uuid:/) });
  });
});
