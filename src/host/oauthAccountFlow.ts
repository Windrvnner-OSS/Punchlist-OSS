import { setTimeout as wait } from 'node:timers/promises';
import type { Credential } from '../backend/signInToken';
import { control } from '../control';
import { redactedCause } from '../backend/requestDiagnostics';
import { readTextKeepingRefusal } from '../backend/requestRetry';
import { accessToken, accountAccessError } from './accessToken';
import { noted } from '../ports/errorNotes';
import { RefreshUnavailable, type AccountFlow } from './accountHost';
import {
  authorize, exchange, jsonOrText, nonce, refusalCode, refreshSignal, refusedReply, refusedRequest,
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
  /** how strictly a token reply is read: its token type and where a missing lifetime comes from */
  reply: Pick<Parameters<typeof accessToken>[1], 'bearer' | 'jwtExpiryFallback'>;
  fetch?: typeof fetch;
}

interface Tokens {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
}

const rotatedToken = (tokens: Tokens) =>
  (typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined);

/**
 * A public OAuth client's sign-in that keeps its refresh token in this host only (RFC 6749 section 6; Google's
 * installed-app and North's flows share it). A reply that names no new refresh token leaves the one just used in place.
 */
export function oauthAccountFlow(options: AccountFlowOptions): AccountFlow {
  const { clientId, token: tokenUrl } = options;
  const { clientSecret, fetch: go = fetch } = options;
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
    const body = answer.read as Tokens | null;
    // A renewal that succeeds without a token is an unusable reply, retried like an outage.
    if (renewing && !body?.access_token) {
      throw new RefreshUnavailable(new Error('The renewal reply had no access token'));
    }
    // The latest refresh token is kept; a reply that returns none leaves the one just used in place.
    const tokens: Tokens = body ?? {};
    refreshToken = rotatedToken(tokens) ?? (renewing ? fields.refresh_token : undefined);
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
  if (renewing && retryableStatus(reply.status)) {
    // an outage's own words (its code and explanation) are kept for the failure log
    const outage = await readTextKeepingRefusal(reply, !reply.ok, signal);
    const secrets = tokenRequestSecrets(form);
    throw new RefreshUnavailable(refusedRequest('The account sign-in service answered', reply.status, outage, secrets));
  }
  // A failed body read follows the same path as a failed exchange, not the token parser.
  const raw = await reply.text().catch(interrupted);
  if (signal.aborted) interrupted();
  return { ok: reply.ok, status: reply.status, read: jsonOrText(raw), form };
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
    if (answer && (last || answer.ok || !retryableStatus(answer.status))) return answer;
    // GAP B: what the service said before this retry stays in the failure log even if the next try succeeds
    if (answer) {
      const secrets = tokenRequestSecrets(answer.form);
      noted(refusedReply('The account sign-in service answered', answer.status, answer.read, secrets),
        'an account sign-in answer before the code exchange was sent again');
    }
    await wait(control.timings.aiRetryWait * 2 ** attempt, undefined, { signal });
  }
}

/** A refresh the service could not answer now: an outage, a timeout or a rate limit (408, 429). */
const retryableStatus = (status: number) => status >= 500 || status === 408 || status === 429;

function tokenRequestSecrets(fields: Record<string, string>): string[] {
  return [fields.code, fields.code_verifier, fields.refresh_token, fields.client_secret].filter(Boolean);
}
