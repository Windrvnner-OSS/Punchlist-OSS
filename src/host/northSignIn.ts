import { jwtExpiry, type Credential } from '../backend/signInToken';
import type { AccountFlow } from './accountHost';
import { authorize, exchange, nonce, refusalCode, takeTurn, type BrowserSignIn } from './oauth';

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

function credentialFrom(tokens: Tokens): Credential {
  const token = tokens.access_token;
  const seconds = tokens.expires_in;
  const type = tokens.token_type;
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)
    || (type !== undefined && (typeof type !== 'string' || type.toLowerCase() !== 'bearer'))) {
    throw new Error('The account sign-in did not return a usable access token.');
  }
  const now = Date.now();
  const expiresAt = seconds === undefined ? jwtExpiry(token)
    : typeof seconds === 'number' && seconds >= 1 ? now + seconds * 1000 : NaN;
  if (expiresAt === null || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new Error('The account sign-in did not return a usable token expiry.');
  }
  return { token, kind: 'sso', expiresAt };
}

/** North uses a registered public client. Refresh tokens rotate and live only in this host. */
export function northSignIn(options: NorthOptions): AccountFlow {
  const { origin, clientId, fetch: go = fetch } = options;
  const tokenUrl = new URL('/api/oauth/token', origin).href;
  const turn = {};
  let refreshToken: string | undefined;

  async function request(io: BrowserSignIn, fields: Record<string, string>) {
    const reply = await exchange(go, tokenUrl, io.signal, { ...fields, client_id: clientId });
    const body = await reply.json().catch(() => undefined);
    io.signal.throwIfAborted();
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
    return credentialFrom(tokens);
  }

  async function signIn(io: BrowserSignIn): Promise<Credential> {
    io.signal.throwIfAborted();
    if (refreshToken) {
      const renewed = await request(io, { grant_type: 'refresh_token', refresh_token: refreshToken });
      if (renewed) return renewed;
    }
    const verifier = nonce();
    const { code, redirectUri } = await authorize({
      authorize: new URL('/api/oauth/authorize', origin).href, token: tokenUrl, clientId,
      registeredPort: 8765, redirectPath: '/callback',
    }, io, verifier, nonce());
    return (await request(io, {
      grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
    }))!;
  }

  return {
    signIn: (io) => takeTurn(turn, () => signIn(io)),
    hasRefresh: () => !!refreshToken,
    forget() { refreshToken = undefined; },
  };
}
