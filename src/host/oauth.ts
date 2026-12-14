/** Native OAuth uses the system browser and a one-use loopback callback (RFC 8252). */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { control } from '../control';
import { chained, expected, whenSettled, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { sha256 } from '../domain/sha256';
import { parseSignInAddress } from '../domain/signInAddress';
import { noted } from '../ports/errorNotes';
import { accessToken } from './accessToken';
import type { Credential } from '../backend/signInToken';

export interface BrowserSignIn {
  openBrowser: (url: string) => Promise<void>;
  signal: AbortSignal;
  fetch?: typeof fetch;
  /** Supplies the one-use callback for a browser that cannot reach the host's loopback (#1739). */
  pasted?: (submit: (address: string) => boolean) => void;
}

export interface OAuthOptions {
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

/**
 * The error for a refused token request: who refused it, the HTTP status and the provider's own `error` and
 * `error_description` (RFC 6749 section 5.2), or the `code` and `message` of an `error` object. `secrets` are what the
 * request sent (a code, a verifier, a refresh token); they are removed in case the provider echoes them back
 * (Decision: No error is thrown away).
 */
export function refusedRequest(
  what: string, status: number, body: unknown, secrets: (string | undefined)[] = [],
): Error {
  const read = typeof body === 'string' ? jsonOrText(body) : body;
  return refusedReply(what, status, read, secrets);
}

/** Format a refusal already decoded to check its error code. */
export function refusedReply(
  what: string, status: number, body: unknown, secrets: (string | undefined)[],
): Error {
  const detail = typeof body === 'string' ? body.trim() : refusalDetail(body);
  const said = [control.models.service, `HTTP ${status}`, ...(detail ? [detail] : [])].join(', ');
  // the fields an OAuth client library keeps on its error (oauth4webapi `ResponseBodyError`), so callers read them
  const known = secrets.filter((secret): secret is string => !!secret);
  const fields = typeof body === 'object' && body !== null ? providerFields(body, known) : {};
  return Object.assign(new Error(withoutSecrets(`${what} (${said})`, known)), { status, ...fields });
}

/**
 * A token reply's JSON. The reply is not JSON when a proxy answered, and Node's parse error quotes the start of the
 * text, which can hold a token: the error keeps its own words with the request's `secrets` removed.
 */
export function parsedReply<T>(text: string, what: string, secrets: (string | undefined)[]): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    expected(error, SyntaxError);
    const known = secrets.filter((secret): secret is string => !!secret);
    const said = withoutSecrets(errorText(error), known);
    throw chained(`${what} sent a reply that is not JSON`, new SyntaxError(said));
  }
}

/** a reply's text as the JSON it holds, or as the text itself when it is not JSON (a proxy's page) */
export function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    expected(error, SyntaxError);
    return text;
  }
}

/** the `error` code and `error_description` of a refusal, when it names them as text */
function providerFields(body: object, secrets: string[]) {
  const { error, error_description: description } = body as { error?: unknown; error_description?: unknown };
  return {
    ...(typeof error === 'string' ? { error: withoutSecrets(error, secrets) } : {}),
    ...(typeof description === 'string' ? { error_description: withoutSecrets(description, secrets) } : {}),
  };
}

/** a refusal field as text: strings as they are, numbers, booleans and objects as JSON */
const shown = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** the provider's error code, then its description, as one piece of text */
function refusalDetail(body: unknown): string {
  const field = (name: string) => (body as Record<string, unknown> | null | undefined)?.[name];
  const error = field('error');
  const nested = typeof error === 'object' ? (error as { message?: unknown } | null)?.message : undefined;
  // North's error body names `error_code` and `message` instead (its token reference documents both shapes)
  const description = field('error_description') ?? nested ?? field('message');
  const code = refusalCode(body) ?? field('error_code');
  const text = [code, typeof description === 'string' ? description : undefined].filter(Boolean).join(': ');
  const traced = ['error_type', 'request_id', 'trace_id', 'error_uri', 'status_code', 'is_retryable', 'details']
    .flatMap((name) => (field(name) === undefined || field(name) === null ? [] : [`${name}=${shown(field(name))}`]));
  return traced.length ? `${text} (${traced.join(', ')})` : text;
}

/** what the loopback callback delivered: the code, where it came back to, and a client id the provider issued */
interface Authorization { code: string; redirectUri: string; clientId: string | null }

/** how long a browser sign-in waits for the person to finish it */
export const SIGN_IN_WAIT_MS = 10 * 60_000;

/** A foreground renewal waits for the service, not for a person to complete a browser flow (#1739). */
export function refreshSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(control.timings.modelWait)]);
}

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
  const said = await reply.text();
  if (!reply.ok) {
    throw refusedRequest('The identity provider refused the authorization code', reply.status, said, [code, verifier]);
  }
  const result = parsedReply<{ access_token?: unknown; expires_in?: unknown; token_type?: unknown }>(
    said, 'The identity provider', [code, verifier],
  );
  // Microsoft Entra can return the lifetime in seconds as a JSON string.
  const lifetime = result.expires_in;
  const expires_in = typeof lifetime === 'string' && /^\d+$/.test(lifetime) ? Number(lifetime) : lifetime;
  return accessToken({ ...result, expires_in }, {
    bearer: 'required', error: 'The identity provider did not return a usable access token.',
  });
}

/** The provider's own refusal on the callback (RFC 6749 4.1.2.1), kept as it came (#1662). */
function declinedText(url: URL): string {
  const said = ['error', 'error_description'].map((name) => url.searchParams.get(name)).filter(Boolean);
  return said.length ? `Sign-in was declined. ${said.join(': ')}` : 'Sign-in was declined.';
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
      failed(new Error(declinedText(url)));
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
    const url = parseSignInAddress(address);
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
  void whenSettled(result);
  try {
    const port = await callbackPort(server, o, io);
    origin = `http://${o.redirectHost ?? HOST}:${port}`;
    const redirectUri = path === '/' ? origin : `${origin}${path}`;
    void io.openBrowser(authorizationUrl(o, redirectUri, verifier, state)).catch(failed);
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
  try {
    server.listen(registeredPort, HOST);
    await once(server, 'listening', { signal: io.signal });
  } catch (error) {
    if (!io.pasted) throw error;
    expected(error, 'EADDRINUSE', 'EPERM', 'EACCES');
    noted(error, 'the account sign-in loopback could not bind, so the callback address can be pasted');
  }
  return registeredPort;
}

function authorizationUrl(o: OAuthOptions, redirectUri: string, verifier: string, state: string): string {
  const url = new URL(o.authorize);
  const challenge = sha256(verifier, 'base64url');
  const parameters = {
    client_id: o.clientId, redirect_uri: redirectUri, response_type: 'code',
    state, code_challenge: challenge, code_challenge_method: 'S256', ...(o.prompt ? { prompt: o.prompt } : {}),
    ...(o.scope === undefined ? {} : { scope: o.scope }),
    ...o.extraAuthorize,
  };
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  return url.href;
}

/** Listens on the preferred port, or on any free one when it is taken. */
async function listen(server: Server, preferred: number | undefined, signal: AbortSignal) {
  if (preferred !== undefined) {
    server.listen(preferred, HOST);
    try { await once(server, 'listening', { signal }); return; } catch (error) {
      expected(error, 'EADDRINUSE');
    }
  }
  server.listen(0, HOST);
  await once(server, 'listening', { signal });
}

const turns = new WeakMap<object, Promise<unknown>>();

/** One sign-in or refresh at a time per session, so a rotating refresh token is never used twice at once. */
export function takeTurn<T>(store: object, run: () => Promise<T>): Promise<T> {
  const turn = whenSettled(turns.get(store) ?? Promise.resolve()).then(run);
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
  redirect: RequestRedirect = 'error',
) {
  return go(url, { method: 'POST', body: new URLSearchParams(form), redirect, signal });
}
