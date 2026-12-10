import type { Credential } from '../backend/signInToken';
import { redactedCause } from '../backend/requestDiagnostics';
import { readTextKeepingRefusal } from '../backend/requestRetry';
import { expected } from '../domain/errors';
import { accessToken, accountAccessError } from './accessToken';
import { RefreshUnavailable, type AccountFlow } from './accountHost';
import {
  authorize, exchange, nonce, refusalCode, refreshSignal, refusedRequest, takeTurn, type BrowserSignIn,
} from './oauth';

interface NorthOptions {
  origin: string;
  clientId: string;
  fetch?: typeof fetch;
}

interface Tokens {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
}

function parsed(raw: string): Tokens | undefined {
  try {
    return JSON.parse(raw) as Tokens;
  } catch (error) {
    // a reply that is not JSON (a proxy's page) has no token fields; its text is kept in the refusal
    expected(error, SyntaxError);
    return undefined;
  }
}

const rotatedToken = (tokens: Tokens) =>
  (typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined);

/** North uses a registered public client. Refresh tokens rotate and live only in this host. */
export function northSignIn(options: NorthOptions): AccountFlow {
  const { origin, clientId, fetch: go = fetch } = options;
  const tokenUrl = new URL('/api/oauth/token', origin).href;
  const turn = {};
  let refreshToken: string | undefined;

  /**
   * One token request. A renewal the service cannot answer, or that outlasts its own deadline, is retried without a
   * new approval; the caller leaving still ends it (#1892).
   */
  async function request(signal: AbortSignal, fields: Record<string, string>, caller: AbortSignal = signal) {
    const renewing = fields.grant_type === 'refresh_token';
    const interrupted = (error?: unknown) => {
      caller.throwIfAborted();
      if (renewing) throw new RefreshUnavailable(error);
      signal.throwIfAborted();
      throw redactedCause(error, tokenRequestSecrets(fields));
    };
    const reply = await exchange(go, tokenUrl, signal, { ...fields, client_id: clientId }).catch(interrupted);
    if (renewing && reply.status >= 500) {
      // an outage's own words (its code and explanation) are kept for the failure log
      const outage = await readTextKeepingRefusal(reply, !reply.ok, signal);
      const secrets = [fields.refresh_token];
      const answered = refusedRequest('The account sign-in service answered', reply.status, outage, secrets);
      throw new RefreshUnavailable(answered);
    }
    // A failed body read follows the same path as a failed exchange, not the token parser.
    const raw = await reply.text().catch(interrupted);
    if (signal.aborted) interrupted();
    const body = parsed(raw);
    if (!reply.ok) return refused(reply.status, raw, fields, renewing && refusalCode(body) === 'invalid_grant');
    // A renewal that succeeds without a token is an unusable reply, retried like an outage.
    if (renewing && !body?.access_token) {
      throw new RefreshUnavailable(new Error('The renewal reply had no access token'));
    }
    // The latest refresh token is kept; a reply that returns none leaves the one just used in place.
    const tokens: Tokens = body ?? {};
    refreshToken = rotatedToken(tokens) ?? (renewing ? fields.refresh_token : undefined);
    return accessToken(tokens, { bearer: 'optional', jwtExpiryFallback: true, error: accountAccessError });
  }

  /** A refused token request: a spent refresh token starts a new sign-in; any other refusal says what it said. */
  function refused(status: number, raw: string, fields: Record<string, string>, spent: boolean): undefined {
    if (spent) {
      refreshToken = undefined;
      return undefined;
    }
    throw refusedRequest('The account sign-in refused the token request', status, raw, tokenRequestSecrets(fields));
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
    const { code, redirectUri } = await authorize({
      authorize: new URL('/api/oauth/authorize', origin).href, token: tokenUrl, clientId,
      registeredPort: 8765, redirectPath: '/callback', scope: 'offline_access',
    }, io, verifier, nonce());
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

function tokenRequestSecrets(fields: Record<string, string>): string[] {
  return [fields.code, fields.code_verifier, fields.refresh_token].filter(Boolean);
}
