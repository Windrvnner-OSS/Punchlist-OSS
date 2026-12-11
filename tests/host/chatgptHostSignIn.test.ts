import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The standalone host signing in with a ChatGPT account through the public sign-in, with the session in memory (#1739).
import { expectOk } from '../expectOk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { accountSignInOn } from '../../src/control';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { chatgptHost } from '../../src/host/chatgptHostSignIn';
import type { AccountHost } from '../../src/host/accountHost';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';
import { standInForLoopback } from './oauthStandIn';

vi.setConfig(processDeadlines('testTimeout'));

vi.mock(import('../../src/control'), async (actual) => {
  const real = await actual();
  const { limits, timings } = real.control;
  return {
    ...real,
    control: { ...real.control, limits: { ...limits, aiRetries: 1 }, timings: { ...timings, aiRetryWait: 100 } },
  };
});

const open: AccountHost[] = [];
afterEach(() => {
  for (const host of open.splice(0)) host.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(expiresIn = 3600, gate?: Promise<void>) {
  const s = standIn();
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  const { store, writes } = memoryStore();
  let latest = '';
  s.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600 } }
    : { body: tokenReply({ nonce: new URL(latest).searchParams.get('nonce')!, expiresIn }) });
  const fetcher: typeof fetch = async (url, init) => {
    if (gate && String(url).endsWith('/oauth/token')) {
      const aborted = new Promise<never>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      await Promise.race([gate, aborted]);
    }
    return s.fetch(url, init);
  };
  const host = chatgptHost({ holder, store, fetch: fetcher, issuer: ISSUER, port: 0 });
  open.push(host);
  asked.renew = () => { void host.renew(); };
  const signin = hostSignIn({
    holder, account: host, apiKey: false, validate: async () => ({ ok: true, value: undefined }),
  });
  const status = async () => resultValue(await signin.status());
  const start = async (connection?: AbortSignal) => {
    expect(await signin.signIn(connection)).toEqual({ ok: true, value: undefined });
    latest = (await status()).link!;
    return latest;
  };
  /** the address the person's browser ends on after approving the link */
  const approved = (link: string, over: Record<string, string> = {}) => {
    const url = new URL(link);
    const back = new URL(url.searchParams.get('redirect_uri')!);
    const params = { state: url.searchParams.get('state')!, code: 'code-1', client_id: ISSUED, ...over };
    return `http://elsewhere.test:9${back.pathname}?${new URLSearchParams(params)}`;
  };
  return { s, holder, host, writes, signin, status, start, approved };
}

describe('the host signing in with the account', () => {
  it('does not start a sign-in by itself when there is nothing to renew', async () => {
    const { holder, host, status, s, writes } = setup();
    await host.renew();
    await expect(holder.get()).rejects.toMatchObject({ code: 'unreachable', signedOut: true });
    await host.renew();
    expect(await status()).toMatchObject({ signedIn: false, sso: true });
    expect((await status()).link).toBeUndefined();
    expect(s.tokenBodies).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('offers single sign-on and gives the link in the status once started', async () => {
    const { status, start } = setup();
    expect(await status()).toMatchObject({ signedIn: false, sso: true });
    expect((await status()).link).toBeUndefined();
    const link = await start();
    expect(new URL(link).origin).toBe(ISSUER);
    expect(await status()).toMatchObject({ signedIn: false, link });
  });

  it('signs in from the pasted address, sets the holder and drops the link', async () => {
    const { signin, holder, status, start, approved } = setup();
    const link = await start();
    expect(await signin.complete!(approved(link))).toEqual({ ok: true, value: undefined });
    const after = await status();
    expect(after).toMatchObject({ signedIn: true });
    expect(after.link).toBeUndefined();
    expect(await holder.get()).toBe('access-1');
  });

  it('takes the loopback callback even after the starting client disconnects', async () => {
    const { holder, status, start } = setup();
    const client = new AbortController();
    const link = new URL(await start(client.signal));
    client.abort();
    const callback = new URL(link.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({
      state: link.searchParams.get('state')!, code: 'loopback-code', client_id: ISSUED,
    }).toString();
    const responseOk = (await fetch(callback)).ok;
    expect(responseOk).toBe(true);
    await expect.poll(status).toMatchObject({ signedIn: true });
    expect(await holder.get()).toBe('access-1');
  });

  it('does not reopen account sign-in after the host starts shutting down', async () => {
    const { host, signin, status } = setup();
    host.close();
    expect((await signin.signIn()).ok).toBe(false);
    expect((await status()).link).toBeUndefined();
  });

  it('refuses an address with the wrong state, keeps the sign-in open and names no secret', async () => {
    const { signin, status, start, approved } = setup();
    const link = await start();
    const bad = await signin.complete!(approved(link, { state: 'forged-state', code: 'secret-code' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    expect(JSON.stringify(bad)).not.toMatch(/forged-state|secret-code/);
    expect((await status()).link).toBe(link);
    expect(await signin.complete!(approved(link))).toEqual({ ok: true, value: undefined });
  });

  it('refuses an address once it is used, and one with nothing pending', async () => {
    const { signin, start, approved } = setup();
    const none = await signin.complete!('http://x.test/auth/callback?state=a&code=b');
    expect(none).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    const link = await start();
    const address = approved(link);
    expectOk(await signin.complete!(address));
    expect((await signin.complete!(address)).ok).toBe(false);
  });

  it('lets a second start replace the first: the old link no longer completes', async () => {
    const { signin, status, start, approved } = setup();
    const first = await start();
    const second = await start();
    expect(second).not.toBe(first);
    expect((await signin.complete!(approved(first))).ok).toBe(false);
    expectOk(await signin.complete!(approved(second)));
    expect((await status()).signedIn).toBe(true);
  });

  it('says so when the address shows the approval was declined, and starts again on request', async () => {
    const { signin, status, start, approved } = setup();
    const link = await start();
    const declined = approved(link, { code: '', error: 'access_denied' });
    expect((await signin.complete!(declined)).ok).toBe(false);
    expect((await status()).problem).toBeTruthy();
    expect((await status()).link).toBeUndefined();
    expect((await start()).length).toBeGreaterThan(0);
    expect((await status()).problem).toBeUndefined();
  });

  it('renews the access token from the kept refresh token when it runs out', async () => {
    const { signin, holder, start, approved } = setup(1);
    expectOk(await signin.complete!(approved(await start())));
    expect(await holder.get()).toBe('access-1');
    await expect.poll(() => holder.get(), { timeout: 4000, interval: 100 }).toBe('access-2');
  });

  it('keeps an API key out of it: the account service takes no key', async () => {
    const { signin } = setup();
    expect((await signin.paste('sk-anything')).ok).toBe(false);
  });
});

describe('the account sign-in under pressure', () => {
  it('tells a callback whose sign-in was replaced while it was finishing that it did not sign in', async () => {
    let release!: () => void;
    const t = setup(3600, new Promise<void>((resolve) => { release = resolve; }));
    const first = await t.start();
    const finishing = t.signin.complete!(t.approved(first));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await t.start();
    release();
    expect((await finishing).ok).toBe(false);
    expect((await t.status()).signedIn).toBe(false);
  });

  it('renews again without a model call after a busy service recovers', async () => {
    standInForLoopback();
    vi.useFakeTimers({ fakeNodeBuiltins: true });
    const t = setup(1);
    expectOk(await t.signin.complete!(t.approved(await t.start())));
    let refusals = 2;
    const normal = t.s.tokenReplies[0];
    t.s.tokenReplies[0] = (body) => body.get('grant_type') === 'refresh_token' && refusals-- > 0
      ? { status: 503, body: { error: 'unavailable' } } : normal(body);
    await vi.advanceTimersByTimeAsync(1200);
    expect(t.holder.signedIn()).toBe(false);
    expect(t.s.tokenBodies).toHaveLength(3);
    expect((await t.status()).problem).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.holder.signedIn()).toBe(true);
    expect(await t.holder.get()).toBe('access-2');
  });

  it('keeps the service\'s own words from a busy renewal in the failure log', async () => {
    standInForLoopback();
    vi.useFakeTimers({ fakeNodeBuiltins: true });
    const notes: string[] = [];
    installErrorNotes((note) => notes.push(`${note.what}: ${note.text}`));
    const t = setup(1);
    expectOk(await t.signin.complete!(t.approved(await t.start())));
    let refusals = 2;
    const normal = t.s.tokenReplies[0];
    t.s.tokenReplies[0] = (body) => body.get('grant_type') === 'refresh_token' && refusals-- > 0
      ? { status: 503, body: { error: 'temporarily_unavailable', error_description: 'maintenance window' } }
      : normal(body);
    await vi.advanceTimersByTimeAsync(1200);
    installErrorNotes(undefined);
    expect(notes.join('\n')).toContain('maintenance window');
  });

  it('follows the control file: the account sign-in is offered only with the account service and sso on', () => {
    const on = { models: { service: 'chatgpt' }, signIn: { sso: true } };
    expect(accountSignInOn(on as never)).toBe(true);
    expect(accountSignInOn({ ...on, signIn: { sso: false } } as never)).toBe(false);
    expect(accountSignInOn({ ...on, models: { service: 'claude' } } as never)).toBe(false);
  });
});

it('An unreadable saved credential does not prevent host startup', async () => {
  const { store } = memoryStore();
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  try {
    const host = chatgptHost({
      holder: tokenHolder({ waitMs: 0 }), issuer: ISSUER,
      store: { ...store, read: () => { throw new Error('Saved credential read refused'); } },
    });
    open.push(host);
    await host.renew();
    expect(host.problem()).toBe('Saved credential read refused');
    expect(notes).toEqual(['Saved credential read refused']);
  } finally {
    installErrorNotes(undefined);
  }
});
