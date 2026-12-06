import { jwtExpiry, type Credential } from '../backend/signInToken';

type TokenReply = { access_token?: unknown; token_type?: unknown; expires_in?: unknown };

interface TokenRules {
  bearer?: 'required' | 'optional';
  jwtExpiryFallback?: true;
  error: string;
}

export function accessToken(
  { access_token: token, token_type: type, expires_in: lifetime }: TokenReply, rules: TokenRules,
): Credential {
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token) || !acceptsBearer(type, rules.bearer)) {
    throw new Error(rules.error);
  }
  const now = Date.now();
  const expiresAt = lifetime == null && rules.jwtExpiryFallback ? jwtExpiry(token)
    : typeof lifetime === 'number' && lifetime >= 1 ? now + lifetime * 1000 : null;
  if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt > Number.MAX_SAFE_INTEGER || expiresAt <= now) {
    throw new Error(rules.error);
  }
  return { token, kind: 'sso', expiresAt };
}

function acceptsBearer(type: unknown, rule: TokenRules['bearer']): boolean {
  if (!rule || (rule === 'optional' && type === undefined)) return true;
  return typeof type === 'string' && type.toLowerCase() === 'bearer';
}

export const accountAccessError = 'The account sign-in did not return a usable access token.';
