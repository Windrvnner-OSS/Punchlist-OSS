import type { Credential } from '../backend/signInToken';
import { accessToken, accountAccessError } from './accessToken';
import { RefreshUnavailable, type AccountFlow } from './accountHost';
import { authorize, exchange, nonce, refusalCode, refreshSignal, takeTurn, type BrowserSignIn } from './oauth';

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
  try { return JSON.parse(raw) as Tokens; } catch { return undefined; }
}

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
      if (renewing) throw new RefreshUnavailable();
      signal.throwIfAborted();
      throw error;
    };
    const reply = await exchange(go, tokenUrl, signal, { ...fields, client_id: clientId }).catch(interrupted);
    if (renewing && reply.status >= 500) throw new RefreshUnavailable();
    // A body that cannot be read is an outage on a renewal, not an unreadable reply to ignore.
    const raw = await reply.text().catch((error: unknown) => (renewing || signal.aborted ? interrupted(error) : ''));
    if (signal.aborted) interrupted();
    const body = parsed(raw);
    if (!reply.ok) {
      if (renewing && refusalCode(body) === 'invalid_grant') {
        refreshToken = undefined;
        return undefined;
      }
      throw new Error('The account sign-in refused the token request.');
    }
    // A renewal that succeeds without a token is an unusable reply, retried like an outage.
    if (renewing && !body?.access_token) throw new RefreshUnavailable();
    // The latest refresh token is kept; a reply that returns none leaves the one just used in place.
    const tokens: Tokens = body ?? {};
    const rotated = typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined;
    refreshToken = rotated ?? (renewing ? fields.refresh_token : undefined);
    return accessToken(tokens, { bearer: 'optional', jwtExpiryFallback: true, error: accountAccessError });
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
