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
  /** Supplies the one-use callback for a browser that cannot reach the host's loopback (#1739). */
  pasted?: (submit: (address: string) => boolean) => void;
}

interface OAuthOptions {
  authorize: string;
  token: string;
  clientId: string;
  scope?: string;
  prompt?: string;
  redirectHost?: 'localhost';
  /** the callback's path; '/' unless the provider fixes another (#1739) */
  redirectPath?: string;
  /** a port to try first; another free one is used when it is taken (#1739) */
  preferredPort?: number;
  /** A registered loopback port that must also be used when the browser callback is pasted. */
  registeredPort?: number;
  /** more parameters on the authorization address */
  extraAuthorize?: Record<string, string>;
}

/** what the loopback callback delivered: the code, where it came back to, and a client id the provider issued */
interface Authorization { code: string; redirectUri: string; clientId: string | null }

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
  const reply = await exchange(io.fetch ?? fetch, o.token, io.signal, form);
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

/** Shares one callback between the local browser and pasted remote-browser addresses (#1875). */
function authorizationCallback(path: string, state: string) {
  let deliver!: (result: Delivered) => void;
  let failed!: (reason: unknown) => void;
  type Delivered = Omit<Authorization, 'redirectUri'>;
  const result = new Promise<Delivered>((resolve, reject) => { deliver = resolve; failed = reject; });
  let settled = false;
  /** what a callback address holds for this sign-in: its code, a refusal, or nothing that is ours (#1739) */
  const read = (url: URL): 'code' | 'declined' | 'foreign' => {
    if (url.pathname !== path || url.searchParams.get('state') !== state) return 'foreign';
    return url.searchParams.get('code') ? 'code' : 'declined';
  };
  const finish = (url: URL, outcome: 'code' | 'declined') => {
    settled = true;
    if (outcome === 'code') {
      deliver({ code: url.searchParams.get('code')!, clientId: url.searchParams.get('client_id') });
    } else {
      failed(new Error('Sign-in was declined.'));
    }
  };
  function serve(req: IncomingMessage, res: ServerResponse, origin: string) {
    if (!origin || req.method !== 'GET' || req.headers.host !== new URL(origin).host
      || !req.url?.startsWith('/')) { res.writeHead(404).end(); return; }
    const url = new URL(`${origin}${req.url}`);
    const outcome = read(url);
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
    if (!settled) finish(url, outcome);
  }
  function submit(address: string) {
    // A remote browser can display a different host and port, but must return this path and state.
    const url = parsed(address);
    if (!url || settled) return false;
    const outcome = read(url);
    if (outcome === 'foreign' || (outcome === 'declined' && !url.searchParams.has('error'))) return false;
    finish(url, outcome);
    return true;
  }
  function cancel() {
    settled = true;
    failed(new Error('Sign-in was closed or timed out.'));
  }
  return { result, serve, submit, cancel, failed };
}

export async function authorize(
  o: OAuthOptions, io: BrowserSignIn, verifier: string, state: string,
): Promise<Authorization> {
  io.signal.throwIfAborted();
  const path = o.redirectPath ?? '/';
  let origin = '';
  const { result, serve, submit, cancel, failed } = authorizationCallback(path, state);
  const server = createServer((req, res) => serve(req, res, origin));
  io.pasted?.((address) => !io.signal.aborted && submit(address));
  io.signal.addEventListener('abort', cancel, { once: true });
  // The callback or cancellation can arrive while the OS is still opening the browser.
  void result.catch(() => {});
  try {
    const port = await callbackPort(server, o, io);
    origin = `http://${o.redirectHost ?? HOST}:${port}`;
    const redirectUri = path === '/' ? origin : `${origin}${path}`;
    const url = new URL(o.authorize);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const parameters = {
      client_id: o.clientId, redirect_uri: redirectUri, response_type: 'code',
      state, code_challenge: challenge, code_challenge_method: 'S256', ...(o.prompt ? { prompt: o.prompt } : {}),
      ...(o.scope === undefined ? {} : { scope: o.scope }),
      ...o.extraAuthorize,
    };
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    void io.openBrowser(url.href).catch(failed);
    return { ...await result, redirectUri };
  } finally {
    io.signal.removeEventListener('abort', cancel);
    server.close();
    if (io.signal.aborted) server.closeAllConnections();
  }
}

/** Registered clients keep their redirect even when the caller must paste the browser's final address. */
async function callbackPort(server: Server, options: OAuthOptions, io: BrowserSignIn): Promise<number> {
  const { registeredPort, preferredPort } = options;
  if (registeredPort === undefined) {
    await listen(server, preferredPort, io.signal);
    return (server.address() as AddressInfo).port;
  }
  server.listen(registeredPort, HOST);
  try {
    await once(server, 'listening', { signal: io.signal });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const cannotListen = code === 'EADDRINUSE' || code === 'EPERM' || code === 'EACCES';
    if (!io.pasted || !cannotListen) throw error;
  }
  return registeredPort;
}

/** an address as a URL, or undefined for text that is not one; a browser may show it without its `http://` start */
function parsed(address: string): URL | undefined {
  const typed = address.trim();
  try {
    return new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`);
  } catch {
    return undefined;
  }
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

const turns = new WeakMap<object, Promise<unknown>>();

/** One sign-in or refresh at a time per session, so a rotating refresh token is never used twice at once. */
export function takeTurn<T>(store: object, run: () => Promise<T>): Promise<T> {
  const turn = (turns.get(store) ?? Promise.resolve()).catch(() => undefined).then(run);
  turns.set(store, turn);
  return turn;
}

/** the machine-readable code of a refused token request, as a plain `error` string or an `error.code` */
export function refusalCode(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | null)?.error;
  const code = typeof error === 'object' && error ? (error as { code?: unknown }).code : error;
  return typeof code === 'string' ? code : undefined;
}

export function exchange(
  go: typeof fetch, url: string, signal: AbortSignal, form: Record<string, string> | URLSearchParams,
) {
  return go(url, { method: 'POST', body: new URLSearchParams(form), redirect: 'error', signal });
}
