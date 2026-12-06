import type { Credential } from '../backend/signInToken';
import { accessToken, accountAccessError } from './accessToken';
import type { AccountFlow } from './accountHost';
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

/** North uses a registered public client. Refresh tokens rotate and live only in this host. */
export function northSignIn(options: NorthOptions): AccountFlow {
  const { origin, clientId, fetch: go = fetch } = options;
  const tokenUrl = new URL('/api/oauth/token', origin).href;
  const turn = {};
  let refreshToken: string | undefined;

  async function request(signal: AbortSignal, fields: Record<string, string>) {
    const reply = await exchange(go, tokenUrl, signal, { ...fields, client_id: clientId });
    const body = await reply.json().catch(() => undefined);
    signal.throwIfAborted();
    if (!reply.ok) {
      if (fields.grant_type === 'refresh_token' && reply.status < 500 && refusalCode(body) === 'invalid_grant') {
        refreshToken = undefined;
        return undefined;
      }
      throw new Error('The account sign-in refused the token request.');
    }
    // The old refresh token is spent even if the new access token is not usable.
    const tokens: Tokens = body ?? {};
    refreshToken = typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined;
    return accessToken(tokens, { bearer: 'optional', jwtExpiryFallback: true, error: accountAccessError });
  }

  async function signIn(io: BrowserSignIn): Promise<Credential> {
    io.signal.throwIfAborted();
    if (refreshToken) {
      const renewed = await request(refreshSignal(io.signal), {
        grant_type: 'refresh_token', refresh_token: refreshToken,
      });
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
