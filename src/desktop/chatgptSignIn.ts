/**
 * Signing in with a ChatGPT account, so the app's AI runs on the person's plan (#1739). It follows the official
 * "Sign in with ChatGPT" flow for open-source apps: an authorization-code flow with PKCE on a loopback address, a
 * first registration through `dynamic_agent_client` that returns a client id of this PC's own, ID-token checks, and
 * a refresh token that renews the access token without opening the browser again.
 *
 * What outlives a sign-out of the access token (host id, client id, refresh token) is kept apart from it
 * (./chatgptSession.ts). A refresh is tried before the browser opens, so an expired access token does not cost a
 * sign-in. Tokens are never logged and never put in an error message.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Credential } from '../backend/signInToken';
import { retrier } from '../backend/retry';
import { control } from '../control';
import { authorize, nonce, SIGN_IN_WAIT_MS, type BrowserSignIn } from './oauth';
import { verifyIdToken } from './idToken';
import type { ChatgptSession, SessionStore } from './chatgptSession';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** how the app names itself to the person approving it in the browser */
const AGENT_NAME = 'Punchlist';
const CALLBACK_PORT = 1455;
/** refresh errors after which the refresh token is useless and a new sign-in is the only way on */
const TERMINAL = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
]);

export interface ChatgptDeps {
  store: SessionStore;
  fetch?: typeof fetch;
  /** the identity service; the real one unless a test stands in */
  issuer?: string;
  /** the callback port to try first; 1455 unless a test asks for any free one */
  port?: number;
}

type Tokens = {
  access_token?: unknown; refresh_token?: unknown; id_token?: unknown; expires_in?: unknown; scope?: unknown;
};

const turns = new WeakMap<SessionStore, Promise<unknown>>();

/** One sign-in or refresh at a time per session, so a rotating refresh token is never used twice at once. */
export function chatgptSignIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  const turn = (turns.get(deps.store) ?? Promise.resolve()).catch(() => undefined).then(() => signIn(deps, io));
  turns.set(deps.store, turn);
  return turn;
}

async function signIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  io.signal.throwIfAborted();
  const session = deps.store.read() ?? chooseHostId(deps.store);
  if (session.refreshToken && session.clientId) {
    const renewed = await refresh(deps, io, session);
    if (renewed) return renewed;
  }
  io.signal.throwIfAborted();
  const signal = AbortSignal.any([io.signal, AbortSignal.timeout(SIGN_IN_WAIT_MS)]);
  return browserSignIn(deps, { ...io, signal }, deps.store.read() ?? session);
}

/** The host id is chosen and kept before the first sign-in, as the provider asks. */
function chooseHostId(store: SessionStore): ChatgptSession {
  const session = { hostId: `urn:uuid:${randomUUID()}` };
  store.write(session);
  return session;
}

async function browserSignIn(deps: ChatgptDeps, io: BrowserSignIn, session: ChatgptSession): Promise<Credential> {
  const issuer = deps.issuer ?? ISSUER;
  const go = deps.fetch ?? fetch;
  const verifier = nonce();
  const state = nonce();
  const idNonce = nonce();
  const registering = !session.clientId;
  const options = {
    authorize: `${issuer}/api/accounts/authorize`, token: `${issuer}/api/accounts/oauth/token`,
    clientId: session.clientId ?? REGISTRATION_CLIENT, scope: SCOPES,
    redirectPath: '/auth/callback', preferredPort: deps.port ?? CALLBACK_PORT,
    extraAuthorize: {
      nonce: idNonce, resource: RESOURCE, ext_agent_host_id: session.hostId,
      ...(registering ? { agent_name_hint: AGENT_NAME } : {}),
    },
  };
  const { code, redirectUri, clientId: issued } = await authorize(options, io, verifier, state);
  const clientId = session.clientId ?? issued;
  // The id a registration returns is the one to exchange with; a different one on a later sign-in is refused.
  if (!clientId || clientId === REGISTRATION_CLIENT || (issued && issued !== clientId)) {
    throw new Error('The account sign-in did not name this app\'s client.');
  }
  const reply = await exchange(go, options.token, io.signal, {
    grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
    redirect_uri: redirectUri, resource: RESOURCE,
  });
  if (!reply.ok) throw new Error('The account sign-in refused the authorization code.');
  const tokens = await reply.json() as Tokens;
  const idToken = text(tokens.id_token);
  if (!idToken || !text(tokens.refresh_token)) throw new Error('The account sign-in returned no ID or refresh token.');
  if (!String(tokens.scope ?? '').split(/\s+/).includes(PLAN_SCOPE)) {
    throw new Error('The account did not allow this app to use its plan.');
  }
  await verifyIdToken(idToken, { issuer, audience: clientId, nonce: idNonce, fetch: go, signal: io.signal });
  const credential = credentialFrom(tokens);
  deps.store.write({ hostId: session.hostId, clientId, refreshToken: text(tokens.refresh_token) });
  return credential;
}

/** A renewal whose request can be sent again without asking the person to sign in. */
export class RefreshUnavailable extends Error {
  constructor() {
    super('The account sign-in service could not be reached.');
  }
}

/** A fresh renewal cycle after the prior one exhausted its retries. */
export const scheduleRenewal = (renew: () => void) => setTimeout(renew, control.timings.aiRetryWait).unref();

/** Returns undefined for a spent refresh token, so sign-in continues in the browser. */
async function refresh(deps: ChatgptDeps, io: BrowserSignIn, session: ChatgptSession): Promise<Credential | undefined> {
  const issuer = deps.issuer ?? ISSUER;
  const go = deps.fetch ?? fetch;
  const form = {
    grant_type: 'refresh_token', client_id: session.clientId!, refresh_token: session.refreshToken!, resource: RESOURCE,
  };
  const retried = retrier({ sleep: (ms) => sleep(ms, undefined, { signal: io.signal }) });
  const { reply, body } = await retried(() => {
    io.signal.throwIfAborted();
    return refreshExchange(go, `${issuer}/api/accounts/oauth/token`, form);
  }).catch((error: unknown) => {
    io.signal.throwIfAborted();
    throw error;
  });
  if (!reply.ok) {
    io.signal.throwIfAborted();
    const code = refusalCode(readRefusal(body));
    if (reply.status >= 400 && reply.status < 500 && code && TERMINAL.has(code)) {
      deps.store.write({ hostId: session.hostId, clientId: session.clientId });
      return undefined;
    }
    throw new Error('The account sign-in could not be renewed.');
  }
  const tokens = JSON.parse(body) as Tokens;
  // The old refresh token is spent. Save its replacement even if this attempt has been cancelled.
  deps.store.write({ ...session, refreshToken: text(tokens.refresh_token) ?? session.refreshToken });
  io.signal.throwIfAborted();
  return credentialFrom(tokens);
}

/** An exchange already sent stays on the session's turn through its body and any rotation write. */
async function refreshExchange(go: typeof fetch, url: string, form: Record<string, string>) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SIGN_IN_WAIT_MS).unref();
  try {
    // Do not follow redirects or mistake their status for a network rejection.
    const reply = await exchange(go, url, deadline.signal, form, 'manual')
      .catch(() => { throw new RefreshUnavailable(); });
    if (reply.status >= 500 && reply.status < 600) {
      void reply.body?.cancel().catch(() => undefined);
      throw new RefreshUnavailable();
    }
    const body = await reply.text().catch(() => {
      if (reply.ok) throw new RefreshUnavailable();
      return '';
    });
    return { reply, body };
  } finally {
    clearTimeout(timer);
  }
}

function readRefusal(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}

/** the machine-readable code of a refused token request, as a plain `error` string or an `error.code` */
function refusalCode(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | null)?.error;
  const code = typeof error === 'object' && error ? (error as { code?: unknown }).code : error;
  return typeof code === 'string' ? code : undefined;
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function exchange(
  go: typeof fetch, url: string, signal: AbortSignal, form: Record<string, string>, redirect: RequestRedirect = 'error',
) {
  return go(url, { method: 'POST', body: new URLSearchParams(form), redirect, signal });
}

function credentialFrom(tokens: Tokens): Credential {
  const token = text(tokens.access_token);
  const seconds = tokens.expires_in;
  if (!token || !/^[\x21-\x7e]+$/.test(token) || typeof seconds !== 'number' || seconds < 1) {
    throw new Error('The account sign-in did not return a usable access token.');
  }
  return { token, kind: 'sso', expiresAt: Date.now() + seconds * 1000 };
}
