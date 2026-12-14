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
import { readTextKeepingRefusal, unreadBody } from '../backend/requestRetry';
import { control } from '../control';
import { accessToken, accountAccessError } from './accessToken';
import { RefreshUnavailable } from './accountHost';
import {
  authorize, exchange, jsonOrText, nonce, parsedReply, refusalCode, refusedReply, refusedRequest,
  SIGN_IN_WAIT_MS, takeTurn, type BrowserSignIn,
} from './oauth';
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

export function chatgptSignIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  return takeTurn(deps.store, () => signIn(deps, io));
}

async function signIn(deps: ChatgptDeps, io: BrowserSignIn): Promise<Credential> {
  io.signal.throwIfAborted();
  const session = deps.store.read() ?? chooseHostId(deps.store);
  if (session.refreshToken && session.clientId) {
    const renewed = await refresh(deps, io.signal, session);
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
  const said = await reply.text();
  if (!reply.ok) {
    throw refusedRequest('The account sign-in refused the authorization code', reply.status, said, [code, verifier]);
  }
  const tokens = parsedReply<Tokens>(said, 'The account sign-in', [code, verifier]);
  const idToken = text(tokens.id_token);
  if (!idToken || !text(tokens.refresh_token)) throw new Error('The account sign-in returned no ID or refresh token.');
  if (!String(tokens.scope ?? '').split(/\s+/).includes(PLAN_SCOPE)) {
    throw new Error('The account did not allow this app to use its plan.');
  }
  await verifyIdToken(idToken, { issuer, audience: clientId, nonce: idNonce, fetch: go, signal: io.signal });
  io.signal.throwIfAborted();
  const credential = accessToken(tokens, { error: accountAccessError });
  deps.store.write({ hostId: session.hostId, clientId, refreshToken: text(tokens.refresh_token) });
  return credential;
}

/** Returns undefined for a spent refresh token, so sign-in continues in the browser. */
async function refresh(
  deps: ChatgptDeps, caller: AbortSignal, session: ChatgptSession,
): Promise<Credential | undefined> {
  // A sent exchange is not cancelled by the caller leaving, so a rotated token is still saved.
  const serviceWait = AbortSignal.timeout(control.timings.modelWait);
  const signal = AbortSignal.any([caller, serviceWait]);
  // The service wait running out is an outage to retry; only the caller leaving ends the renewal (#1739).
  const stopped = () => {
    caller.throwIfAborted();
    if (signal.aborted) throw new RefreshUnavailable(signal.reason);
  };
  const issuer = deps.issuer ?? ISSUER;
  const go = deps.fetch ?? fetch;
  const form = {
    grant_type: 'refresh_token', client_id: session.clientId!, refresh_token: session.refreshToken!, resource: RESOURCE,
  };
  const retried = retrier({ sleep: (ms) => sleep(ms, undefined, { signal }) });
  const { reply, body } = await retried(() => {
    stopped();
    return refreshExchange(go, `${issuer}/api/accounts/oauth/token`, form, serviceWait);
  }).catch((error: unknown) => {
    stopped();
    throw error;
  });
  if (!reply.ok) {
    stopped();
    const read = jsonOrText(body);
    const code = refusalCode(read);
    if (reply.status >= 400 && reply.status < 500 && code && TERMINAL.has(code)) {
      deps.store.write({ hostId: session.hostId, clientId: session.clientId });
      return undefined;
    }
    throw refusedReply('The account sign-in could not be renewed', reply.status, read, [session.refreshToken!]);
  }
  const tokens = parsedReply<Tokens>(body, 'The account sign-in', [session.refreshToken]);
  // The old refresh token is spent. Save its replacement even if this attempt has been cancelled.
  deps.store.write({ ...session, refreshToken: text(tokens.refresh_token) ?? session.refreshToken });
  stopped();
  return accessToken(tokens, { error: accountAccessError });
}

/**
 * Sign-out revokes the refresh token at the `revocation_endpoint` of the issuer's OpenID configuration: a form POST of
 * `token`, `token_type_hint=refresh_token` and the issued `client_id`; an empty 200 is success, also for a token
 * already invalid (OpenAI's "Sign in with ChatGPT" token-sharing docs, profiles and sessions). A network failure or
 * 5xx is retried with backoff. Throws when revocation could not be confirmed, with the service's own words.
 */
export async function revokeRefreshToken(deps: ChatgptDeps, session: ChatgptSession): Promise<void> {
  const issuer = deps.issuer ?? ISSUER;
  const go = deps.fetch ?? fetch;
  const wait = AbortSignal.timeout(control.timings.modelWait);
  const retried = retrier({ sleep: (ms) => sleep(ms, undefined, { signal: wait }) });
  const discovery = await retried(() => discoveryDocument(go, `${issuer}/.well-known/openid-configuration`, wait));
  const endpoint = discovery.revocation_endpoint;
  if (typeof endpoint !== 'string') {
    throw new Error('The account sign-in service published no revocation endpoint');
  }
  const form = { token: session.refreshToken!, token_type_hint: 'refresh_token', client_id: session.clientId! };
  const { reply, body } = await retried(() => refreshExchange(go, endpoint, form, wait));
  if (!reply.ok) {
    const read = jsonOrText(body);
    throw refusedReply('The account sign-in could not be revoked', reply.status, read, [session.refreshToken!]);
  }
}

/** The issuer's OpenID configuration. A failed read keeps the service's own words; a network failure or 5xx retries. */
async function discoveryDocument(go: typeof fetch, url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const reply = await go(url, { signal, redirect: 'error' });
  const body = await reply.text();
  if (reply.status >= 500) throw new Error(`The account sign-in service answered ${reply.status}: ${body}`);
  const read = jsonOrText(body);
  if (!reply.ok) throw refusedReply('The account sign-in service published no configuration', reply.status, read, []);
  return (typeof read === 'object' && read ? read : {}) as Record<string, unknown>;
}

/** An exchange already sent stays on the session's turn through its body and any rotation write. */
async function refreshExchange(
  go: typeof fetch, url: string, form: Record<string, string>, wait: AbortSignal,
) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SIGN_IN_WAIT_MS).unref();
  const either = AbortSignal.any([deadline.signal, wait]);
  try {
    // Do not follow redirects or mistake their status for a network rejection.
    const reply = await exchange(go, url, either, form, 'manual')
      .catch((error: unknown) => { throw new RefreshUnavailable(error); });
    if (reply.status >= 500 && reply.status < 600) {
      // an outage's own words (its code and explanation) are kept for the failure log
      const outage = await readTextKeepingRefusal(reply, !reply.ok, either);
      const secrets = [form.refresh_token ?? form.token];
      const answered = refusedRequest('The account sign-in service answered', reply.status, outage, secrets);
      throw new RefreshUnavailable(answered);
    }
    const body = await reply.text().catch((error: unknown) => {
      if (reply.ok) throw new RefreshUnavailable(error);
      return unreadBody(error);
    });
    return { reply, body };
  } finally {
    clearTimeout(timer);
  }
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
