import { setTimeout as wait } from 'node:timers/promises';
import type { Credential } from '../backend/signInToken';
import { control } from '../control';
import { redactedCause } from '../backend/requestDiagnostics';
import {
  readTextKeepingRefusal, retryAfterMs, retryDelayMs, RETRY_AFTER_MAX_MS, withJitter,
} from '../backend/requestRetry';
import { accessToken, accountAccessError } from './accessToken';
import { noted } from '../ports/errorNotes';
import { RefreshUnavailable, type AccountFlow } from './accountHost';
import {
  authorize, exchange, jsonOrText, parsedReply, nonce, refusalCode, refreshSignal, refusedReply, refusedRequest,
  takeTurn, type BrowserSignIn, type OAuthOptions,
} from './oauth';

/** What differs between providers that keep a refresh token: their endpoints, authorization parameters and replies. */
export interface AccountFlowOptions {
  /** the authorization page and the parameters its address carries */
  approval: Omit<OAuthOptions, 'clientId' | 'token'>;
  token: string;
  clientId: string;
  /** a secret issued with the client; Google's installed-app guide makes it optional, so it is sent only when set */
  clientSecret?: string;
  /** a scope the code exchange's reply must grant when it lists scopes (Google guide, step 6) */
  requiredScope?: string;
  /** a text field the service documents as required in every 200 reply (North's `token`) */
  requiredReplyField?: string;
  /** how strictly a token reply is read: its token type and where a missing lifetime comes from */
  reply: Pick<Parameters<typeof accessToken>[1], 'bearer' | 'jwtExpiryFallback'>;
  fetch?: typeof fetch;
}

interface Tokens {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  scope?: unknown;
}

const rotatedToken = (tokens: Tokens) =>
  (typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined);

/**
 * A public OAuth client's sign-in that keeps its refresh token in this host only (RFC 6749 section 6; Google's
 * installed-app and North's flows share it). A reply that names no new refresh token leaves the one just used in place.
 */
export function oauthAccountFlow(options: AccountFlowOptions): AccountFlow {
  const { clientId, clientSecret, token: tokenUrl, fetch: go = fetch } = options;
  const sender: TokenSender = { url: tokenUrl, clientId, clientSecret, go };
  const turn = {};
  let refreshToken: string | undefined;

  /** One token request, read as the shared reply rules say; it keeps or drops the refresh token the reply names. */
  async function request(signal: AbortSignal, fields: Record<string, string>, caller: AbortSignal = signal) {
    const renewing = fields.grant_type === 'refresh_token';
    const answer = await sendWithRetries(sender, signal, fields, caller);
    if (!answer.ok) {
      const spent = renewing && refusalCode(answer.read) === 'invalid_grant';
      return refused(answer.status, answer.read, answer.form, spent);
    }
    const tokens = (answer.read as Tokens | null) ?? {};
    // A renewal's rotated token is kept even when the rest of its reply is unusable: the service has spent the old one.
    if (renewing) refreshToken = rotatedToken(tokens) ?? fields.refresh_token;
    checkReply(tokens, options, renewing);
    if (!renewing) refreshToken = rotatedToken(tokens);
    return accessToken(tokens, { ...options.reply, error: accountAccessError });
  }

  /** A refused token request: a spent refresh token starts a new sign-in; any other refusal says what it said. */
  function refused(status: number, body: unknown, form: Record<string, string>, spent: boolean): undefined {
    if (spent) {
      refreshToken = undefined;
      // the provider's own refusal is kept for the failure log, though the person only sees a new approval link
      noted(refusedReply('The account sign-in refused the refresh token', status, body, tokenRequestSecrets(form)),
        'a spent account sign-in refresh token');
      return undefined;
    }
    throw refusedReply('The account sign-in refused the token request', status, body, tokenRequestSecrets(form));
  }

  async function signIn(io: BrowserSignIn): Promise<Credential> {
    io.signal.throwIfAborted();
    if (refreshToken) {
      const renewed = await request(refreshSignal(io.signal), {
        grant_type: 'refresh_token', refresh_token: refreshToken,
      }, io.signal);
      if (renewed) return renewed;
    }
    const verifier = nonce();
    const approval = { ...options.approval, token: tokenUrl, clientId };
    const { code, redirectUri } = await authorize(approval, io, verifier, nonce());
    return (await request(io.signal, {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
    }))!;
  }

  return {
    signIn: (io) => takeTurn(turn, () => signIn(io)),
    hasRefresh: () => !!refreshToken,
    forget() { refreshToken = undefined; },
  };
}

/** A reply that lists the scopes granted (space-delimited, case-sensitive) must include the one asked for (#1662). */
function checkGranted(tokens: { scope?: unknown }, required?: string): void {
  if (!required || typeof tokens.scope !== 'string') return;
  if (tokens.scope.split(' ').includes(required)) return;
  throw new Error(`The account sign-in granted the scopes "${tokens.scope}" but not the requested scope ${required}`);
}

/** What the service documents about every 200 reply: its required field, and for a code exchange its granted scope. */
function checkReply(tokens: Tokens, options: AccountFlowOptions, renewing: boolean): void {
  // A renewal that succeeds without a token is an unusable reply, retried like an outage.
  if (renewing && !tokens.access_token) {
    throw new RefreshUnavailable(new Error('The renewal reply had no access token'));
  }
  checkGranted(tokens, renewing ? undefined : options.requiredScope);
  if (options.requiredReplyField) requireField(tokens, options.requiredReplyField, renewing);
}

/** A 200 reply must carry the field its documentation marks required; a renewal without it is retried (#1662). */
function requireField(tokens: Tokens, name: string, renewing: boolean): void {
  if (typeof (tokens as Record<string, unknown>)[name] === 'string') return;
  const missing = new Error(`The account sign-in reply had no \`${name}\` field`);
  throw renewing ? new RefreshUnavailable(missing) : missing;
}

interface TokenSender {
  url: string;
  clientId: string;
  clientSecret?: string;
  go: typeof fetch;
}

interface TokenAnswer {
  ok: boolean;
  status: number;
  /** the reply's JSON, or its text when it is not JSON */
  read: unknown;
  /** the reply's headers, for a `Retry-After` wait */
  headers: Headers;
  /** the request's form, so a refusal can remove the secrets the request sent */
  form: Record<string, string>;
}

/**
 * Sends one token request. A renewal the service cannot answer, or that outlasts its own deadline, throws
 * `RefreshUnavailable` so it is retried without a new approval; the caller leaving still ends it (#1892).
 */
async function sendTokenRequest(
  sender: TokenSender, signal: AbortSignal, fields: Record<string, string>, caller: AbortSignal,
): Promise<TokenAnswer> {
  const renewing = fields.grant_type === 'refresh_token';
  const secret: Record<string, string> = sender.clientSecret ? { client_secret: sender.clientSecret } : {};
  const form = { ...fields, client_id: sender.clientId, ...secret };
  const interrupted = (error?: unknown) => {
    caller.throwIfAborted();
    if (renewing) throw new RefreshUnavailable(redactedCause(error, tokenRequestSecrets(form)));
    signal.throwIfAborted();
    throw redactedCause(error, tokenRequestSecrets(form));
  };
  const reply = await exchange(sender.go, sender.url, signal, form).catch(interrupted);
  // A refusal's words are kept even when its body cannot be read; a body failure follows the exchange failure path.
  const raw = await readTextKeepingRefusal(reply, !reply.ok, signal).catch(interrupted);
  if (signal.aborted) interrupted();
  if (renewing && !reply.ok && mayRetry(reply.status, jsonOrText(raw))) {
    throw new RefreshUnavailable(
      refusedRequest('The account sign-in service answered', reply.status, raw, tokenRequestSecrets(form)));
  }
  // A 200 reply that is not JSON (a proxy's page) keeps its parse failure, redacted, like any failed exchange.
  const read = reply.ok ? okReply(raw, form, interrupted) : jsonOrText(raw);
  return { ok: reply.ok, status: reply.status, read, headers: reply.headers, form };
}

/** The JSON of a 200 reply; text that is not JSON ends the request through `interrupted`, its secrets removed. */
function okReply(raw: string, form: Record<string, string>, interrupted: (error?: unknown) => never): unknown {
  try {
    return parsedReply<unknown>(raw, 'The account sign-in service', tokenRequestSecrets(form));
  } catch (error) {
    return interrupted(error);
  }
}

/**
 * A code exchange the service answers with 408, 429 or 5xx, or does not answer at all, is sent again with the same
 * code, up to `limits.aiRetries` times with the doubling wait of `timings.aiRetryWait`, as Google's client retries
 * its token POST (RETRY_CONFIG in google-auth-library-nodejs, gaxios retry defaults). A renewal has its own retry
 * through `RefreshUnavailable`.
 */
async function sendWithRetries(
  sender: TokenSender, signal: AbortSignal, fields: Record<string, string>, caller: AbortSignal,
): Promise<TokenAnswer> {
  const renewing = fields.grant_type === 'refresh_token';
  for (let attempt = 0; ; attempt++) {
    const last = renewing || attempt >= control.limits.aiRetries;
    const answer = await sendTokenRequest(sender, signal, fields, caller).catch((error: unknown) => {
      // a failure of this request's own: the caller leaving or the deadline ends it, any other failure is sent again
      if (last || signal.aborted) throw error;
      noted(error, 'sending the account sign-in code exchange again');
    });
    if (answer && (last || answer.ok || !mayRetry(answer.status, answer.read))) return answer;
    // what the service said before this retry stays in the failure log even if the next try succeeds
    if (answer) {
      const secrets = tokenRequestSecrets(answer.form);
      noted(refusedReply('The account sign-in service answered', answer.status, answer.read, secrets),
        'an account sign-in answer before the code exchange was sent again');
    }
    await wait(accountRetryWait(answer, attempt), undefined, { signal });
  }
}

/**
 * Whether a refused token request may be sent again: the reply's own boolean `is_retryable` when it has one (North's
 * 403, 404, 422 and 429 bodies), else the status (#1662).
 */
function mayRetry(status: number, body: unknown): boolean {
  const flag = (body as { is_retryable?: unknown } | null)?.is_retryable;
  return typeof flag === 'boolean' ? flag : retryableStatus(status);
}

/**
 * How long to wait before asking again: the time the service names (`Retry-After`, or North's
 * `details.retry_after_seconds`), at most a minute as for model calls, else the doubling wait (#1662).
 */
export function accountRetryWait(answer: TokenAnswer | void, attempt: number): number {
  const details = (answer?.read as { details?: { retry_after_seconds?: unknown } } | null)?.details;
  const named = answer && (retryDelayMs(answer.headers) ?? retryAfterMs(details?.retry_after_seconds));
  return named === undefined || named === null
    ? withJitter(control.timings.aiRetryWait * 2 ** attempt)
    : Math.min(named, RETRY_AFTER_MAX_MS);
}

/** A refresh the service could not answer now: an outage, a timeout or a rate limit (408, 429). */
const retryableStatus = (status: number) => status >= 500 || status === 408 || status === 429;

function tokenRequestSecrets(fields: Record<string, string>): string[] {
  return [fields.code, fields.code_verifier, fields.refresh_token, fields.client_secret].filter(Boolean);
}
