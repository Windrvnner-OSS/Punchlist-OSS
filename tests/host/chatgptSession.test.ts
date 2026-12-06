// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memorySession } from '../../src/host/chatgptSession';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { ISSUED, ISSUER, standIn, tokenReply } from './chatgptStandIn';
import { standInForLoopback } from './oauthStandIn';

it('holds account state for one host run only', () => {
  const first = memorySession();
  const session = { hostId: 'urn:uuid:test', clientId: 'oaiapp_test', refreshToken: 'test-refresh' };
  first.write(session);
  expect(first.read()).toEqual(session);
  expect(memorySession().read()).toBeUndefined();
});

describe('account session after pasted approval', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(spent: boolean) {
    standInForLoopback();
    const store = memorySession();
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
