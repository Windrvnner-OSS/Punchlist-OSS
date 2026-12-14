/** Stands in for the ChatGPT account service's identity endpoints, with real RS256 signatures (#1739). */
import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { vi } from 'vitest';
import type { BrowserSignIn } from '../../src/host/oauth';
import type { ChatgptSession, SessionStore } from '../../src/host/chatgptSession';
import { noted } from '../../src/ports/errorNotes';

export const ISSUER = 'https://auth.example.test';
export const ISSUED = 'oaiapp_issued';
export const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (value: object | Buffer) =>
  (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url');

export function signedToken(claims: object, key: KeyObject = pair.privateKey, kid = 'test-key') {
  const body = `${b64({ alg: 'RS256', kid })}.${b64(claims)}`;
  return `${body}.${b64(createSign('RSA-SHA256').update(body).sign(key))}`;
}
export const wrongKey = other.privateKey;

export interface Reply { status?: number; body: object }
export interface Standin {
  fetch: typeof fetch;
  tokenBodies: URLSearchParams[];
  /** the form of each call to the revocation endpoint, and the status it answers (an empty 200 unless set) */
  revokeBodies: URLSearchParams[];
  revokeStatus: { code: number };
  /** the failing revocation reply repeats the token it was sent */
  revokeEchoesToken?: boolean;
  /** what the next token call answers, in order; the last repeats */
  tokenReplies: ((body: URLSearchParams) => Reply)[];
}

export function standIn(issuer = ISSUER): Standin {
  const tokenBodies: URLSearchParams[] = [];
  const revokeBodies: URLSearchParams[] = [];
  const revokeStatus = { code: 200 };
  const tokenReplies: Standin['tokenReplies'] = [];
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const answer = (reply: Reply) => new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const address = String(url);
    if (address === `${issuer}/.well-known/openid-configuration`) {
      return answer({ body: { issuer, jwks_uri: `${issuer}/jwks`, revocation_endpoint: `${issuer}/revoke` } });
    }
    if (address === `${issuer}/revoke`) {
      const sent = new URLSearchParams(String(init?.body));
      revokeBodies.push(sent);
      const failure = `{"error":"server_error","echo":"${standin.revokeEchoesToken ? sent.get('token') : ''}"}`;
      return new Response(revokeStatus.code === 200 ? '' : failure, { status: revokeStatus.code });
    }
    if (address === `${issuer}/jwks`) return answer({ body: { keys: [jwk] } });
    if (address === `${issuer}/api/accounts/oauth/token`) {
      const body = new URLSearchParams(String(init?.body));
      tokenBodies.push(body);
      const reply = tokenReplies[Math.min(tokenBodies.length - 1, tokenReplies.length - 1)];
      return answer(reply(body));
    }
    return new Response('not found', { status: 404 });
  });
  const standin: Standin = { fetch: fetcher, tokenBodies, tokenReplies, revokeBodies, revokeStatus };
  return standin;
}

/** a good token reply for a code exchange: the ID token carries the nonce the browser step was given */
export function tokenReply(over: {
  nonce: string; issuer?: string; audience?: string; scope?: string; key?: KeyObject; exp?: number; expiresIn?: number;
}) {
  const exp = over.exp ?? Math.floor(Date.now() / 1000) + 3600;
  const idToken = signedToken({
    iss: over.issuer ?? ISSUER, aud: over.audience ?? ISSUED, exp, sub: 'account-1', nonce: over.nonce,
  }, over.key);
  return {
    access_token: 'access-1', refresh_token: 'refresh-1', id_token: idToken, token_type: 'Bearer',
    expires_in: over.expiresIn ?? 3600, scope: over.scope ?? SCOPES,
  };
}

export function memoryStore(initial?: ChatgptSession) {
  const writes: ChatgptSession[] = [];
  let kept = initial;
  const store: SessionStore & { fail: boolean } = {
    fail: false,
    read: () => kept,
    write(session) {
      if (store.fail) throw new Error('the sign-in could not be saved');
      kept = structuredClone(session);
      writes.push(kept);
    },
  };
  return { store, writes };
}

/** Plays the browser: opens the authorization address, then calls back with the code like the provider would. */
export function browserThat(
  seen: { url?: URL },
  callback: (url: URL) => Record<string, string> = () => ({ client_id: ISSUED }),
): BrowserSignIn['openBrowser'] {
  return async (address) => {
    const url = new URL(address);
    seen.url = url;
    const back = new URL(url.searchParams.get('redirect_uri')!);
    const code = `code-${randomBytes(3).toString('hex')}`;
    const params = { state: url.searchParams.get('state')!, code, ...callback(url) };
    back.search = new URLSearchParams(params).toString();
    void fetch(back).catch((error) => noted(error, 'a failure this test lets happen'));
  };
}
