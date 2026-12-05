// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { chatgptSignIn } from '../../src/desktop/chatgptSignIn';
import { browserThat, ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';

const SAVED = {
  hostId: 'urn:uuid:11111111-1111-4111-8111-111111111111', clientId: ISSUED, refreshToken: 'refresh-0',
};
const refreshed = (refresh: string) => ({
  body: { access_token: `access-${refresh}`, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 },
});

function setup(saved = SAVED) {
  const s = standIn();
  const seen: { url?: URL } = {};
  const { store, writes } = memoryStore(saved);
  const run = () => chatgptSignIn({ store, fetch: s.fetch, issuer: ISSUER, port: 0 },
    { signal: AbortSignal.timeout(5000), openBrowser: browserThat(seen) });
  return { s, seen, store, writes, run };
}

describe('renewing a ChatGPT account sign-in', () => {
  it('renews with the saved refresh token and the issued client, without the browser', async () => {
    const { s, seen, writes, run } = setup();
    s.tokenReplies.push(() => refreshed('refresh-1'));
    const credential = await run();
    const body = s.tokenBodies[0];
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'refresh_token', client_id: ISSUED, refresh_token: 'refresh-0', resource: 'https://api.openai.com/v1',
    });
    expect(seen.url).toBeUndefined();
    expect(credential).toMatchObject({ token: 'access-refresh-1', kind: 'sso' });
    expect(writes.at(-1)).toEqual({ ...SAVED, refreshToken: 'refresh-1' });
  });

  it('keeps the newest refresh token when two renewals ask at once', async () => {
    const { s, run } = setup();
    let count = 0;
    s.tokenReplies.push(() => refreshed(`refresh-${++count}`));
    await Promise.all([run(), run()]);
    expect(s.tokenBodies.map((b) => b.get('refresh_token'))).toEqual(['refresh-0', 'refresh-1']);
  });

  it.each([
    ['a plain error code', { error: 'refresh_token_reused' }],
    ['an error object with a code', { error: { code: 'refresh_token_reused', message: 'gone' } }],
  ])('reads a refused refresh token from %s', async (_name, body) => {
    const { s, seen, writes, run } = setup();
    s.tokenReplies.push(() => ({ status: 400, body }));
    s.tokenReplies.push(() => ({ body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')! }) }));
    await run();
    expect(writes[0]).toEqual({ hostId: SAVED.hostId, clientId: ISSUED });
  });

  it('saves a rotated refresh token even when the new access token is unusable', async () => {
    const { s, writes, run } = setup();
    s.tokenReplies.push(() => ({ body: { access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 0 } }));
    await expect(run()).rejects.toThrow();
    expect(writes.at(-1)).toMatchObject({ refreshToken: 'refresh-9' });
  });

  it.each([
    'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
    'refresh_token_invalidated', 'refresh_token_reused',
  ])('drops a refresh token refused as %s and signs in again with the same client and host', async (code) => {
    const { s, seen, writes, run } = setup();
    s.tokenReplies.push(() => ({ status: 400, body: { error: code } }));
    s.tokenReplies.push(() => ({ body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')! }) }));
    await run();
    expect(writes[0]).toEqual({ hostId: SAVED.hostId, clientId: ISSUED });
    expect(seen.url!.searchParams.get('client_id')).toBe(ISSUED);
    expect(seen.url!.searchParams.get('ext_agent_host_id')).toBe(SAVED.hostId);
    expect(writes.at(-1)).toMatchObject({ clientId: ISSUED, refreshToken: 'refresh-1' });
  });

  it.each([
    ['the service is busy', { status: 503, body: { error: 'server_error' } }],
    ['the client is refused', { status: 401, body: { error: 'invalid_client' } }],
  ])('keeps the session and opens no browser when %s', async (_name, reply) => {
    const { s, seen, writes, run } = setup();
    s.tokenReplies.push(() => reply);
    await expect(run()).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(seen.url).toBeUndefined();
  });

  it('fails when the rotated refresh token cannot be saved', async () => {
    const { s, store, run } = setup();
    s.tokenReplies.push(() => refreshed('refresh-1'));
    store.fail = true;
    await expect(run()).rejects.toThrow('could not be saved');
  });
});
