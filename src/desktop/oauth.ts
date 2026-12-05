/** Native OAuth uses the system browser and a one-use loopback callback (RFC 8252). */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Credential } from '../backend/signInToken';

export interface BrowserSignIn {
  openBrowser: (url: string) => Promise<void>;
  signal: AbortSignal;
  fetch?: typeof fetch;
  /**
   * Hands over a function that finishes the sign-in with the address the browser ended on, for a person whose browser
   * cannot reach the loopback (#1739). It returns whether the address was taken; it is taken once.
   */
  pasted?: (submit: (address: string) => boolean) => void;
}

export interface OAuthOptions {
  authorize: string;
  token: string;
  clientId: string;
  scope: string;
  prompt?: string;
  redirectHost?: 'localhost';
  /** the callback's path; '/' unless the provider fixes another (#1739) */
  redirectPath?: string;
  /** a port to try first; another free one is used when it is taken (#1739) */
  preferredPort?: number;
  /** more parameters on the authorization address */
  extraAuthorize?: Record<string, string>;
}

/** what the loopback callback delivered: the code, where it came back to, and a client id the provider issued */
export interface Authorization { code: string; redirectUri: string; clientId: string | null }

/** how long a browser sign-in waits for the person to finish it */
export const SIGN_IN_WAIT_MS = 10 * 60_000;

const HOST = '127.0.0.1';
export const nonce = () => randomBytes(32).toString('base64url');

export async function oauthSignIn(o: OAuthOptions, io: BrowserSignIn): Promise<Credential> {
  const verifier = nonce();
  const state = nonce();
  const { code, redirectUri } = await authorize(o, io, verifier, state);
  const form = new URLSearchParams({
    grant_type: 'authorization_code', client_id: o.clientId, code, code_verifier: verifier, redirect_uri: redirectUri,
  });
  const reply = await (io.fetch ?? fetch)(o.token, {
    method: 'POST', body: form, redirect: 'error', signal: io.signal,
  });
  if (!reply.ok) throw new Error('The identity provider refused the authorization code.');
  const result = await reply.json() as { access_token?: unknown; expires_in?: unknown; token_type?: unknown };
  const { access_token: token, token_type: tokenType, expires_in: lifetime } = result;
  // Microsoft Entra can return the lifetime in seconds as a JSON string.
  const seconds = typeof lifetime === 'string' && /^\d+$/.test(lifetime) ? Number(lifetime) : lifetime;
  const expiresAt = typeof seconds === 'number' && seconds >= 1 ? Date.now() + seconds * 1000 : NaN;
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)
    || typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'
    || !Number.isFinite(expiresAt) || expiresAt > Number.MAX_SAFE_INTEGER) {
    throw new Error('The identity provider did not return a usable access token.');
  }
  return { token, kind: 'sso', expiresAt };
}

export async function authorize(
  o: OAuthOptions, io: BrowserSignIn, verifier: string, state: string,
): Promise<Authorization> {
  io.signal.throwIfAborted();
  const path = o.redirectPath ?? '/';
  const delivery = callbackDelivery(path, state);
  let origin = '';
  const server = createServer((req, res) => answerLoopback(req, res, origin, delivery));
  io.pasted?.((address) => submitPasted(address, delivery));
  const cancel = () => delivery.failed(new Error('Sign-in was closed or timed out.'));
  io.signal.addEventListener('abort', cancel, { once: true });
  // The callback or cancellation can arrive while the OS is still opening the browser.
  void delivery.result.catch(() => {});
  try {
    await listen(server, o.preferredPort, io.signal);
    origin = `http://${o.redirectHost ?? HOST}:${(server.address() as AddressInfo).port}`;
    const redirectUri = path === '/' ? origin : `${origin}${path}`;
    void io.openBrowser(authorizationUrl(o, redirectUri, verifier, state)).catch(delivery.failed);
    return { ...await delivery.result, redirectUri };
  } finally {
    io.signal.removeEventListener('abort', cancel);
    server.close();
    if (io.signal.aborted) server.closeAllConnections();
  }
}

/** Loopback and pasted input share the same path, state and one-use result (#1739). */
function callbackDelivery(path: string, state: string) {
  let deliver!: (result: Delivered) => void;
  let failed!: (reason: unknown) => void;
  type Delivered = Omit<Authorization, 'redirectUri'>;
  const result = new Promise<Delivered>((resolve, reject) => {
    deliver = resolve;
    failed = reject;
  });
  let settled = false;
  return {
    result, failed,
    read(url: URL): 'code' | 'declined' | 'foreign' {
      if (url.pathname !== path || url.searchParams.get('state') !== state) return 'foreign';
      return url.searchParams.get('code') ? 'code' : 'declined';
    },
    finish(url: URL, outcome: 'code' | 'declined') {
      if (settled) return false;
      settled = true;
      if (outcome === 'code') {
        deliver({ code: url.searchParams.get('code')!, clientId: url.searchParams.get('client_id') });
      } else failed(new Error('Sign-in was declined.'));
      return true;
    },
  };
}

type CallbackDelivery = ReturnType<typeof callbackDelivery>;

function answerLoopback(req: IncomingMessage, res: ServerResponse, origin: string, delivery: CallbackDelivery) {
  if (!origin || req.method !== 'GET' || req.headers.host !== new URL(origin).host || !req.url?.startsWith('/')) {
    res.writeHead(404).end();
    return;
  }
  const url = new URL(`${origin}${req.url}`);
  const outcome = delivery.read(url);
  if (outcome === 'foreign') {
    res.writeHead(400).end('This is not the sign-in requested by Punchlist.');
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close',
  });
  res.end(outcome === 'code'
    ? 'Return to Punchlist to finish signing in.'
    : 'Sign-in was declined. Return to Punchlist to retry.');
  delivery.finish(url, outcome);
}

function submitPasted(address: string, delivery: CallbackDelivery): boolean {
  // Only the path and query count: the browser on another machine may show a different host or port.
  const url = parsed(address);
  if (!url) return false;
  const outcome = delivery.read(url);
  if (outcome === 'foreign' || (outcome === 'declined' && !url.searchParams.has('error'))) return false;
  return delivery.finish(url, outcome);
}

function authorizationUrl(o: OAuthOptions, redirectUri: string, verifier: string, state: string): string {
  const url = new URL(o.authorize);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const parameters = {
    client_id: o.clientId, redirect_uri: redirectUri, scope: o.scope, response_type: 'code',
    state, code_challenge: challenge, code_challenge_method: 'S256', ...(o.prompt ? { prompt: o.prompt } : {}),
    ...o.extraAuthorize,
  };
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  return url.href;
}

/** an address as a URL, or undefined for text that is not one; a browser may show it without its `http://` start */
function parsed(address: string): URL | undefined {
  const typed = address.trim();
  try { return new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`); } catch { return undefined; }
}

/** Listens on the preferred port, or on any free one when it is taken. */
async function listen(server: Server, preferred: number | undefined, signal: AbortSignal) {
  if (preferred !== undefined) {
    server.listen(preferred, HOST);
    try { await once(server, 'listening', { signal }); return; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  server.listen(0, HOST);
  await once(server, 'listening', { signal });
}
