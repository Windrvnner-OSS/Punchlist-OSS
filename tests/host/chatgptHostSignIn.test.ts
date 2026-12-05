// @vitest-environment node
// The standalone host signing in with a ChatGPT account through the public sign-in, with the session in memory (#1739).
import { afterEach, describe, expect, it } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import { chatgptHost, type ChatgptHost } from '../../src/host/chatgptHostSignIn';
import { hostSignIn } from '../../src/host/hostSignIn';
import { ISSUED, ISSUER, memoryStore, standIn, tokenReply } from '../desktop/chatgptStandIn';

const open: ChatgptHost[] = [];
afterEach(() => { for (const host of open.splice(0)) host.close(); });

function setup(expiresIn = 3600) {
  const s = standIn();
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  const { store, writes } = memoryStore();
  const nonceOf = (body: URLSearchParams) => linkOf().searchParams.get('nonce')!;
  let latest = '';
  const linkOf = () => new URL(latest);
  s.tokenReplies.push((body) => body.get('grant_type') === 'refresh_token'
    ? { body: { access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600 } }
    : { body: tokenReply({ nonce: nonceOf(body), expiresIn }) });
  const host = chatgptHost({ holder, store, fetch: s.fetch, issuer: ISSUER, port: 0 });
  open.push(host);
  asked.renew = () => { void host.renew(); };
  const signin = hostSignIn({ holder, validate: async () => ({ ok: true, value: undefined }), chatgpt: host });
  const status = async () => resultValue(await signin.status());
  const start = async () => {
    expect(await signin.signIn()).toEqual({ ok: true, value: undefined });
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
  return { s, holder, writes, signin, status, start, approved };
}

describe('the host signing in with the account', () => {
  it('does not start a sign-in by itself when there is nothing to renew', async () => {
    const { holder, status } = setup();
    await expect(holder.get()).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await status()).link).toBeUndefined();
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
    expect((await signin.complete!(address)).ok).toBe(true);
    expect((await signin.complete!(address)).ok).toBe(false);
  });

  it('lets a second start replace the first: the old link no longer completes', async () => {
    const { signin, status, start, approved } = setup();
    const first = await start();
    const second = await start();
    expect(second).not.toBe(first);
    expect((await signin.complete!(approved(first))).ok).toBe(false);
    expect((await signin.complete!(approved(second))).ok).toBe(true);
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
    expect((await signin.complete!(approved(await start()))).ok).toBe(true);
    expect(await holder.get()).toBe('access-1');
    await expect.poll(() => holder.get(), { timeout: 4000, interval: 100 }).toBe('access-2');
  });

  it('keeps an API key out of it: the account service takes no key', async () => {
    const { signin } = setup();
    expect((await signin.paste('sk-anything')).ok).toBe(false);
  });
});
