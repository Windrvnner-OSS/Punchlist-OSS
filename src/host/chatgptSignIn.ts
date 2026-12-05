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
import type { Credential } from '../backend/signInToken';
import { authorize, nonce, type BrowserSignIn } from './oauth';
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
function takeTurn<T>(store: SessionStore, run: () => Promise<T>): Promise<T> {
  const turn = (turns.get(store) ?? Promise.resolve()).catch(() => undefined).then(run);
  turns.set(store, turn);
  return turn;
}

export function chatgptSignIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  return takeTurn(deps.store, () => signIn(deps, io));
}

/** Boot and access-token expiry may renew a saved account without opening a browser (#1739). */
export function renewChatgptSignIn(deps: ChatgptDeps, signal: AbortSignal): Promise<Credential | undefined> {
  return takeTurn(deps.store, async () => {
    signal.throwIfAborted();
    const session = deps.store.read();
    if (session?.refreshToken && session.clientId) return refresh(deps, signal, session);
  });
}

async function signIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  const session = deps.store.read() ?? chooseHostId(deps.store);
  if (session.refreshToken && session.clientId) {
    const renewed = await refresh(deps, io.signal, session);
    if (renewed) return renewed;
  }
  return browserSignIn(deps, io, deps.store.read() ?? session);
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
  deps.store.write({ hostId: session.hostId, clientId, refreshToken: text(tokens.refresh_token), idToken });
  return credential;
}

/**
 * Renews the access token. Returns undefined when the refresh token is no longer usable (it is then dropped, keeping
 * the host id and client id, and the browser sign-in follows); a refused client or a service that could not be reached
 * is an error and keeps the session as it is.
 */
async function refresh(
  deps: ChatgptDeps, signal: AbortSignal, session: ChatgptSession,
): Promise<Credential | undefined> {
  const issuer = deps.issuer ?? ISSUER;
  const reply = await exchange(deps.fetch ?? fetch, `${issuer}/api/accounts/oauth/token`, signal, {
    grant_type: 'refresh_token', client_id: session.clientId!, refresh_token: session.refreshToken!, resource: RESOURCE,
  });
  if (!reply.ok) {
    const code = refusalCode(await reply.json().catch(() => ({})));
    if (reply.status < 500 && code && TERMINAL.has(code)) {
      deps.store.write({ hostId: session.hostId, clientId: session.clientId });
      return undefined;
    }
    throw new Error('The account sign-in could not be renewed.');
  }
  const tokens = await reply.json() as Tokens;
  // The old refresh token is spent, so the rotated one is kept before anything else can fail.
  deps.store.write({ ...session, refreshToken: text(tokens.refresh_token) ?? session.refreshToken });
  return credentialFrom(tokens);
}

/** the machine-readable code of a refused token request, as a plain `error` string or an `error.code` */
function refusalCode(body: unknown): string | undefined {
  const error = (body as { error?: unknown } | null)?.error;
  const code = typeof error === 'object' && error ? (error as { code?: unknown }).code : error;
  return typeof code === 'string' ? code : undefined;
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function exchange(go: typeof fetch, url: string, signal: AbortSignal, form: Record<string, string>) {
  return go(url, { method: 'POST', body: new URLSearchParams(form), redirect: 'error', signal });
}

function credentialFrom(tokens: Tokens): Credential {
  const token = text(tokens.access_token);
  const seconds = tokens.expires_in;
  if (!token || !/^[\x21-\x7e]+$/.test(token) || typeof seconds !== 'number' || seconds < 1) {
    throw new Error('The account sign-in did not return a usable access token.');
  }
  return { token, kind: 'sso', expiresAt: Date.now() + seconds * 1000 };
}
