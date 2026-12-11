// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { verifyIdToken } from '../../src/host/idToken';
import {
  browserThat, ISSUED, ISSUER, memoryStore, SCOPES, standIn, tokenReply, wrongKey,
} from './chatgptStandIn';

function setup(over: Partial<Parameters<typeof tokenReply>[0]> = {}, saved?: Parameters<typeof memoryStore>[0]) {
  const s = standIn();
  const seen: { url?: URL } = {};
  const { store, writes } = memoryStore(saved);
  s.tokenReplies.push(() => ({ body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')!, ...over }) }));
  const run = (callback?: Parameters<typeof browserThat>[1]) => chatgptSignIn({
    store, fetch: s.fetch, issuer: ISSUER, port: 0,
  }, { signal: AbortSignal.timeout(5000), openBrowser: browserThat(seen, callback) });
  return { s, seen, store, writes, run };
}

describe('signing in with a ChatGPT account', () => {
  it('registers once, keeps the issued client id, and exchanges the code with it', async () => {
    const { s, seen, writes, run } = setup();
    const credential = await run();
    const asked = seen.url!;
    expect(`${asked.origin}${asked.pathname}`).toBe(`${ISSUER}/api/accounts/authorize`);
    expect(asked.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(asked.searchParams.get('ext_agent_host_id')).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(asked.searchParams.get('agent_name_hint')).toBeTruthy();
    expect(asked.searchParams.get('scope')).toBe(SCOPES);
    expect(asked.searchParams.get('nonce')).toBeTruthy();
    expect(asked.searchParams.get('resource')).toBe('https://api.openai.com/v1');
    const redirect = new URL(asked.searchParams.get('redirect_uri')!);
    expect([redirect.hostname, redirect.pathname]).toEqual(['127.0.0.1', '/auth/callback']);
    const exchange = s.tokenBodies[0];
    expect(exchange.get('client_id')).toBe(ISSUED);
    expect(exchange.get('resource')).toBe('https://api.openai.com/v1');
    expect(exchange.get('redirect_uri')).toBe(asked.searchParams.get('redirect_uri'));
    expect(exchange.get('code_verifier')).toBeTruthy();
    expect(credential).toMatchObject({ token: 'access-1', kind: 'sso' });
    expect(writes[0]).toEqual({ hostId: asked.searchParams.get('ext_agent_host_id') });
    expect(writes.at(-1)).toStrictEqual({
      hostId: asked.searchParams.get('ext_agent_host_id'), clientId: ISSUED, refreshToken: 'refresh-1',
    });
  });

  it('keeps the host id from before the browser opens, and reuses both ids on the next sign-in', async () => {
    const first = setup();
    await first.run();
    const saved = first.writes.at(-1)!;
    // after a refresh token stops working only the host id and client id remain
    const second = setup({}, { hostId: saved.hostId, clientId: saved.clientId });
    await second.run(() => ({}));
    const asked = second.seen.url!;
    expect(asked.searchParams.get('client_id')).toBe(ISSUED);
    expect(asked.searchParams.get('ext_agent_host_id')).toBe(saved.hostId);
    expect(asked.searchParams.has('agent_name_hint')).toBe(false);
  });

  const verificationFailed = /ID token was refused: verification failed/;
  it.each([
    ['missing client', () => ({}), {}, /did not name this app's client/, undefined],
    ['missing plan permission', undefined,
      { scope: 'openid profile email offline_access' }, /did not allow/, undefined],
    ['wrong audience', undefined, { audience: 'someone-else' }, verificationFailed, { claim: 'aud' }],
    ['wrong issuer', undefined, { issuer: 'https://other.example.test' }, verificationFailed, { claim: 'iss' }],
    ['wrong signature', undefined, { key: wrongKey }, verificationFailed,
      { code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' }],
    ['expired ID token', undefined, { exp: 1 }, verificationFailed, { code: 'ERR_JWT_EXPIRED', claim: 'exp' }],
  ] as const)('saves no credentials for %s', async (_name, callback, over, reason, cause) => {
    const { seen, store, writes, run } = setup(over);
    await expect(run(callback)).rejects.toMatchObject({
      message: expect.stringMatching(reason),
      ...(cause ? { cause } : {}),
    });
    const hostId = seen.url!.searchParams.get('ext_agent_host_id');
    expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(writes).toEqual([{ hostId }]);
    expect(store.read()).toEqual({ hostId });
  });

  it('refuses a malformed ID token without echoing any of it', async () => {
    const claims = Buffer.from(JSON.stringify({ sub: 'sentinel@example.test' })).toString('base64url');
    await expect(verifyIdToken(`not-json.${claims}.sig`, { issuer: ISSUER, audience: ISSUED, fetch: standIn().fetch }))
      .rejects.toThrow(/^The account's ID token was refused: [^@]*\.$/);
  });

  it('rejects a callback that names a different client than the one saved', async () => {
    const saved = { hostId: 'urn:uuid:11111111-1111-4111-8111-111111111111', clientId: ISSUED };
    const { run, store, writes } = setup({}, saved);
    await expect(run(() => ({ client_id: 'oaiapp_other' }))).rejects.toThrow("did not name this app's client");
    expect(writes).toEqual([]);
    expect(store.read()).toEqual(saved);
  });

  it('rejects a nonce the ID token does not repeat', async () => {
    const s = standIn();
    s.tokenReplies.push(() => ({ body: tokenReply({ nonce: 'not-the-one' }) }));
    const { store, writes } = memoryStore();
    const seen: { url?: URL } = {};
    await expect(chatgptSignIn({ store, fetch: s.fetch, issuer: ISSUER, port: 0 },
      { signal: AbortSignal.timeout(5000), openBrowser: browserThat(seen) }))
      .rejects.toThrow('ID token was refused: another nonce');
    expect(writes).toEqual([{ hostId: seen.url!.searchParams.get('ext_agent_host_id') }]);
  });

  it('fails the sign-in when it cannot be saved, instead of using it unsaved', async () => {
    const { seen, store, writes, run } = setup();
    const original = store.write;
    store.write = (session) => {
      if (session.refreshToken) throw new Error('disk full');
      original(session);
    };
    await expect(run()).rejects.toThrow('disk full');
    expect(writes).toEqual([{ hostId: seen.url!.searchParams.get('ext_agent_host_id') }]);
  });
});
