/**
 * Checks the ID token against the issuer's published RS256 key and validates its claims (#1739).
 * Returns the verified claims or refuses the token without echoing it.
 */
import { createPublicKey, type JsonWebKeyInput } from 'node:crypto';
import { errors, jwtVerify } from 'jose';
import { chained } from '../domain/errors';

type Jwk = JsonWebKeyInput['key'] & { kid?: string };

interface IdTokenCheck {
  issuer: string;
  audience: string;
  /** the nonce sent with the authorization request; not checked on a refresh, which carries none */
  nonce?: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
  now?: number;
}

interface IdClaims { sub: string; [claim: string]: unknown }

export async function verifyIdToken(token: string, check: IdTokenCheck): Promise<IdClaims> {
  const claims = await verifiedClaims(token, check);
  // Preserve exact expiry for fractional NumericDates because the verifier rounds its clock down to seconds.
  if (typeof claims.exp === 'number' && claims.exp * 1000 <= (check.now ?? Date.now())) {
    throw new Error("The account's ID token was refused: it has expired.");
  }
  if (check.nonce !== undefined && claims.nonce !== check.nonce) {
    throw new Error("The account's ID token was refused: another nonce.");
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    throw new Error("The account's ID token was refused: it names no account.");
  }
  return { ...claims, sub: claims.sub };
}

async function verifiedClaims(token: string, check: IdTokenCheck) {
  try {
    const { payload } = await jwtVerify(token, async ({ kid }) => {
      const key = await publishedKey(check, kid);
      return createPublicKey({ key, format: 'jwk' });
    }, {
      algorithms: ['RS256'],
      issuer: check.issuer,
      audience: check.audience,
      requiredClaims: ['exp'],
      currentDate: check.now === undefined ? undefined : new Date(check.now),
    });
    return payload;
  } catch (error) {
    hideClaimsInCause(error);
    throw chained("The account's ID token was refused: verification failed.", error);
  }
}

function hideClaimsInCause(error: unknown): void {
  if (error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired) {
    // Error-chain formatting serializes plain-object causes. Keep the original error without printing claims.
    if (typeof error.cause === 'object' && error.cause !== null) {
      Object.defineProperty(error.cause, 'payload', { enumerable: false });
    }
  }
}

async function publishedKey(check: IdTokenCheck, kid: unknown): Promise<Jwk> {
  const json = async (url: string) => {
    const reply = await check.fetch(url, { signal: check.signal, redirect: 'error' });
    if (!reply.ok) throw new Error('The sign-in service did not publish its keys.');
    return await reply.json() as Record<string, unknown>;
  };
  const configuration = await json(`${check.issuer}/.well-known/openid-configuration`);
  if (typeof configuration.jwks_uri !== 'string') throw new Error('The sign-in service did not publish its keys.');
  const { keys } = await json(configuration.jwks_uri) as { keys?: Jwk[] };
  const found = keys?.find((candidate) => candidate.kid === kid);
  if (!found) throw new Error('The ID token was signed with a key the service does not publish.');
  return found;
}
