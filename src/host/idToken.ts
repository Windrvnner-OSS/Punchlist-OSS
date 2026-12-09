/**
 * Checks an OpenID ID token the way the provider's documentation asks: the RS256 signature against the key set the
 * issuer publishes, then issuer, audience, expiry and nonce (#1739). Returns the claims, or throws without echoing the
 * token.
 */
import { createPublicKey, createVerify } from 'node:crypto';
import { chained } from '../domain/errors';
import { noted } from '../ports/errorNotes';

type Jwk = Record<string, unknown> & { kid?: string };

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

/** a token part as JSON; a part that is not JSON says nothing of what it held */
function part(text: string): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as Record<string, unknown>; }
  catch (error) { throw chained("The account's ID token was refused: it is not a token.", error); }
}

export async function verifyIdToken(token: string, check: IdTokenCheck): Promise<IdClaims> {
  const refused = (why: string) => new Error(`The account's ID token was refused: ${why}.`);
  const parts = token.split('.');
  if (parts.length !== 3) throw refused('it is not a token');
  const header = part(parts[0]);
  const claims = part(parts[1]);
  if (header.alg !== 'RS256') throw refused('it is not signed with RS256');
  const key = await publishedKey(check, header.kid);
  const signed = signatureMatches(`${parts[0]}.${parts[1]}`, parts[2], key);
  if (!signed) throw refused('its signature does not match');
  if (claims.iss !== check.issuer) throw refused('another issuer');
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(check.audience)) throw refused('another audience');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= (check.now ?? Date.now())) throw refused('it has expired');
  if (check.nonce !== undefined && claims.nonce !== check.nonce) throw refused('another nonce');
  if (typeof claims.sub !== 'string' || !claims.sub) throw refused('it names no account');
  return claims as IdClaims;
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

function signatureMatches(signed: string, signature: string, key: Jwk): boolean {
  try {
    return createVerify('RSA-SHA256').update(signed)
      .verify(createPublicKey({ key: key as never, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  } catch (error) {
    // a key that cannot be read cannot match; the token is refused, and why is recorded
    noted(error, 'The ID token signature could not be checked');
    return false;
  }
}
