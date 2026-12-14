import type { Credential } from '../backend/signInToken';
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
  const { clientId, token: tokenUrl, fetch: go = fetch } = options;
  const clientSecretField: Record<string, string> = options.clientSecret ? { client_secret: options.clientSecret } : {};
  const turn = {};
  let refreshToken: string | undefined;

  /**
   * One token request. A renewal the service cannot answer, or that outlasts its own deadline, is retried without a
   * new approval; the caller leaving still ends it (#1892).
   */
  async function request(signal: AbortSignal, fields: Record<string, string>, caller: AbortSignal = signal) {
    const renewing = fields.grant_type === 'refresh_token';
    const form = { ...fields, client_id: clientId, ...clientSecretField };
    const interrupted = (error?: unknown) => {
      caller.throwIfAborted();
      if (renewing) throw new RefreshUnavailable(redactedCause(error, tokenRequestSecrets(form)));
      signal.throwIfAborted();
      throw redactedCause(error, tokenRequestSecrets(form));
    };
    const reply = await exchange(go, tokenUrl, signal, form).catch(interrupted);
    if (renewing && retryableStatus(reply.status)) {
      // an outage's own words (its code and explanation) are kept for the failure log
      const outage = await readTextKeepingRefusal(reply, !reply.ok, signal);
      const secrets = tokenRequestSecrets(form);
      const answered = refusedRequest('The account sign-in service answered', reply.status, outage, secrets);
      throw new RefreshUnavailable(answered);
    }
    // A failed body read follows the same path as a failed exchange, not the token parser.
    const raw = await reply.text().catch(interrupted);
    if (signal.aborted) interrupted();
    const read = jsonOrText(raw);
    if (!reply.ok) return refused(reply.status, read, form, renewing && refusalCode(read) === 'invalid_grant');
    const body = read as Tokens | null;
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

/** A refresh the service could not answer now: an outage, a timeout or a rate limit (408, 429). */
const retryableStatus = (status: number) => status >= 500 || status === 408 || status === 429;

function tokenRequestSecrets(fields: Record<string, string>): string[] {
  return [fields.code, fields.code_verifier, fields.refresh_token, fields.client_secret].filter(Boolean);
}
