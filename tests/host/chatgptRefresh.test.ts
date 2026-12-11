// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { RefreshUnavailable } from '../../src/host/accountHost';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { browserThat, ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';
import { noted } from '../../src/ports/errorNotes';

const SAVED = {
  hostId: 'urn:uuid:11111111-1111-4111-8111-111111111111', clientId: ISSUED, refreshToken: 'refresh-0',
};
const refreshed = (refresh: string) => ({
  body: { access_token: `access-${refresh}`, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 },
});

function setup() {
  const s = standIn();
  const seen: { url?: URL } = {};
  const { store, writes } = memoryStore(SAVED);
  const run = (signal = AbortSignal.timeout(5000), fetcher = s.fetch) =>
    chatgptSignIn({ store, fetch: fetcher, issuer: ISSUER, port: 0 }, { signal, openBrowser: browserThat(seen) });
  return { s, seen, store, writes, run };
}

const settings = vi.hoisted(() => ({ retries: undefined as number | undefined }));
vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { limits, timings } = real.control;
  const tries = { ...limits, get aiRetries() { return settings.retries ?? limits.aiRetries; } };
  return { ...real, control: { ...real.control, limits: tries, timings: { ...timings, aiRetryWait: 100 } } };
});

afterEach(() => {
  vi.useRealTimers();
  settings.retries = undefined;
});

function clock(retries: number) {
  vi.useFakeTimers({ fakeNodeBuiltins: true });
  settings.retries = retries;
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
    await expect(run()).rejects.toThrow('The account sign-in did not return a usable access token.');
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

  it('waits for the configured backoff after a network error and a 503', async () => {
    clock(2);
    const { s, seen, run } = setup();
    s.tokenReplies.push(
      () => { throw new TypeError('fetch failed'); },
      () => ({ status: 503, body: { error: 'invalid_grant' } }),
      () => refreshed('refresh-1'),
    );
    const result = run().then(
      (credential) => credential.token,
      (error) => {
        noted(error, 'a refresh that fails');
        return 'failed';
      },
    );
    for (const [wait, requests] of [[0, 1], [99, 1], [1, 2], [199, 2], [1, 3]]) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(s.tokenBodies.map((body) => body.get('refresh_token'))).toEqual(Array(requests).fill('refresh-0'));
    }
    expect(await result).toBe('access-refresh-1');
    expect(seen.url).toBeUndefined();
  });

  it.each([
    ['offline', () => { throw new TypeError('fetch failed'); }, 0, RefreshUnavailable],
    ['service busy', () => ({ status: 503, body: { error: 'invalid_grant' } }), 0, RefreshUnavailable],
    ['client refused', () => ({ status: 401, body: { error: 'invalid_client' } }), 2, /could not be renewed/],
  ] as const)('keeps the session and opens no browser when %s', async (_name, reply, retries, error) => {
    clock(retries);
    const { s, seen, writes, run } = setup();
    s.tokenReplies.push(reply);
    const rejected = expect(run()).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(300);
    await rejected;
    expect(s.tokenBodies).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(seen.url).toBeUndefined();
  });

  it('refuses a redirect without retrying it or following it', async () => {
    clock(2);
    const { seen, writes, run } = setup();
    const requests: RequestRedirect[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const redirect = init?.redirect ?? 'follow';
      requests.push(redirect);
      // Node fetch with redirect:error rejects before returning the HTTP response.
      if (redirect === 'error') throw new TypeError('fetch failed');
      return Response.json({ error: 'invalid_grant' }, { status: 302, headers: { location: '/elsewhere' } });
    };
    const result = run(undefined, fetcher).then(() => 'signed in', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(300);
    expect(requests).toEqual(['manual']);
    expect(await result).toBe(
      `The account sign-in could not be renewed (${control.models.service}, HTTP 302, invalid_grant)`,
    );
    expect(writes).toEqual([]);
    expect(seen.url).toBeUndefined();
  });

  it('saves rotation after cancellation before a successor posts, and skips a cancelled queued attempt', async () => {
    clock(0);
    const { s, seen, run } = setup();
    const first = new AbortController();
    const queued = new AbortController();
    let releaseBody!: () => void;
    s.tokenReplies.push(() => refreshed('refresh-2'));
    const fetcher: typeof fetch = async (_url, init) => {
      s.tokenBodies.push(new URLSearchParams(String(init?.body)));
      return new Response(new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener('abort', () => stream.error(init.signal!.reason), { once: true });
          releaseBody = () => {
            stream.enqueue(new TextEncoder().encode(JSON.stringify(refreshed('refresh-1').body)));
            stream.close();
          };
        },
      }));
    };
    const superseded = run(first.signal, fetcher).then(() => 'signed in', (error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(0);
    first.abort();
    const skipped = run(queued.signal).then(() => 'signed in', (error: Error) => error.name);
    const successor = run();
    queued.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.tokenBodies.map((form) => form.get('refresh_token'))).toEqual(['refresh-0']);
    releaseBody();
    expect(await superseded).toBe('AbortError');
    expect(await skipped).toBe('AbortError');
    expect((await successor).token).toBe('access-refresh-2');
    expect(s.tokenBodies.map((form) => form.get('refresh_token'))).toEqual(['refresh-0', 'refresh-1']);
    expect(seen.url).toBeUndefined();
  });

  it('does not send another request when cancelled during backoff', async () => {
    clock(2);
    const { s, seen, run } = setup();
    s.tokenReplies.push(() => ({ status: 503, body: { error: 'unavailable' } }));
    const controller = new AbortController();
    const stopped = run(controller.signal).then(() => 'signed in', (error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await stopped).toBe('AbortError');
    await vi.advanceTimersByTimeAsync(500);
    expect(s.tokenBodies).toHaveLength(1);
    expect(seen.url).toBeUndefined();
  });

  it('fails when the rotated refresh token cannot be saved', async () => {
    const { s, store, run } = setup();
    s.tokenReplies.push(() => refreshed('refresh-1'));
    store.fail = true;
    await expect(run()).rejects.toThrow('could not be saved');
  });
});
