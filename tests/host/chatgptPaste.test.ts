// @vitest-environment node
// Finishing the account sign-in with a pasted callback address, for a PC whose browser cannot reach the loopback (#1739).
import { describe, expect, it } from 'vitest';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { ISSUED, ISSUER, memoryStore, standIn, tokenReply } from './chatgptStandIn';

/** A sign-in whose browser is a person: the link is recorded, and the address is pasted by the test. */
function pending() {
  const s = standIn();
  const { store, writes } = memoryStore();
  const seen: { url?: URL; submit?: (address: string) => boolean } = {};
  let opened!: () => void;
  const linked = new Promise<void>((resolve) => { opened = resolve; });
  s.tokenReplies.push(() => ({ body: tokenReply({ nonce: seen.url!.searchParams.get('nonce')! }) }));
  const controller = new AbortController();
  const result = chatgptSignIn({ store, fetch: s.fetch, issuer: ISSUER, port: 0 }, {
    signal: controller.signal,
    openBrowser: async (address) => { seen.url = new URL(address); opened(); },
    pasted: (submit) => { seen.submit = submit; },
  });
  // Report a failed listener or exchange without waiting for a link that will never arrive.
  const ready = Promise.race([linked, result.then(() => {
    throw new Error('Sign-in finished before publishing a link.');
  })]);
  /** the address a browser would show after approval; the host and port are whatever the person's machine used */
  const approved = (over: Record<string, string> = {}) => {
    const back = new URL(seen.url!.searchParams.get('redirect_uri')!);
    const params = { state: seen.url!.searchParams.get('state')!, code: 'code-1', client_id: ISSUED, ...over };
    return `http://elsewhere.test:9/${back.pathname.slice(1)}?${new URLSearchParams(params)}`;
  };
  return { s, seen, linked: ready, result, controller, writes, approved };
}

describe('a pasted callback address', () => {
  it('finishes the sign-in, whatever host and port the address shows', async () => {
    const p = pending();
    await p.linked;
    expect(p.seen.submit!(p.approved())).toBe(true);
    await expect(p.result).resolves.toMatchObject({ token: 'access-1', kind: 'sso' });
    expect(p.s.tokenBodies[0].get('redirect_uri')).toBe(p.seen.url!.searchParams.get('redirect_uri'));
  });

  it('takes an address copied without its http:// start, as a browser may show it', async () => {
    const p = pending();
    await p.linked;
    expect(p.seen.submit!(p.approved().replace('http://', ''))).toBe(true);
    await expect(p.result).resolves.toMatchObject({ token: 'access-1' });
  });

  it.each([
    ['another state', { state: 'someone-elses' }],
    ['no code', { code: '' }],
  ])('is refused for %s, and the sign-in stays open', async (_name, over) => {
    const p = pending();
    await p.linked;
    expect(p.seen.submit!(p.approved(over))).toBe(false);
    expect(p.seen.submit!(p.approved())).toBe(true);
    await expect(p.result).resolves.toMatchObject({ token: 'access-1' });
  });

  it('is refused for another path', async () => {
    const p = pending();
    await p.linked;
    expect(p.seen.submit!(p.approved().replace('/auth/callback', '/elsewhere'))).toBe(false);
    p.controller.abort();
  });

  it('ends the sign-in when the address says it was declined', async () => {
    const p = pending();
    await p.linked;
    const declined = `http://x.test/auth/callback?state=${p.seen.url!.searchParams.get('state')}&error=access_denied`;
    expect(p.seen.submit!(declined)).toBe(true);
    await expect(p.result).rejects.toThrow('declined');
  });

  it('keeps the provider\'s own words when the address says it was declined (#1662)', async () => {
    const p = pending();
    await p.linked;
    const state = p.seen.url!.searchParams.get('state');
    const declined = `http://x.test/auth/callback?state=${state}&error=access_denied`
      + '&error_description=Blocked+by+policy';
    expect(p.seen.submit!(declined)).toBe(true);
    await expect(p.result).rejects.toThrow('Sign-in was declined. access_denied: Blocked by policy');
  });

  it('is spent after one use, and refused with nothing pending', async () => {
    const p = pending();
    await p.linked;
    const address = p.approved();
    expect(p.seen.submit!(address)).toBe(true);
    expect(p.seen.submit!(address)).toBe(false);
    await p.result;
    expect(p.seen.submit!(address)).toBe(false);
  });

  it('is refused text that is not an address', async () => {
    const p = pending();
    await p.linked;
    expect(p.seen.submit!('not an address')).toBe(false);
    p.controller.abort();
  });
});
