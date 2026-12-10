// @vitest-environment node
import { expect, it } from 'vitest';
import { errorChainText } from '../../src/domain/result';
import { verifyIdToken } from '../../src/host/idToken';
import { ISSUED, ISSUER, signedToken, standIn, wrongKey } from './chatgptStandIn';

const now = 2_000_000_000;
const claims = { iss: ISSUER, aud: ISSUED, exp: now + 1, nbf: now, sub: 'account-1', nonce: 'request-nonce' };

function check() {
  return { issuer: ISSUER, audience: ISSUED, nonce: claims.nonce, fetch: standIn().fetch, now: now * 1000 };
}

it('returns the verified claims once the token is current', async () => {
  await expect(verifyIdToken(signedToken(claims), check())).resolves.toEqual(claims);
});

it('accepts the expected audience in a list and does not require a nonce on refresh', async () => {
  const refreshed = { ...claims, aud: ['other', ISSUED], nonce: undefined };
  await expect(verifyIdToken(signedToken(refreshed), { ...check(), nonce: undefined }))
    .resolves.toMatchObject({ sub: claims.sub, aud: refreshed.aud });
});

it.each([
  ['not yet valid', { nbf: now + 1 }, '"nbf" claim timestamp check failed'],
  ['already expired', { exp: now - 1 }, '"exp" claim timestamp check failed'],
  ['at exact expiry', { exp: now }, '"exp" claim timestamp check failed'],
  ['for another issuer', { iss: 'https://other.example.test' }, 'unexpected "iss" claim value'],
  ['for another audience', { aud: ['other'] }, 'unexpected "aud" claim value'],
  ['for another nonce', { nonce: 'other' }, 'another nonce'],
  ['without an issuer', { iss: undefined }, 'missing required "iss" claim'],
  ['without an audience', { aud: undefined }, 'missing required "aud" claim'],
  ['without expiry', { exp: undefined }, 'missing required "exp" claim'],
  ['without a subject', { sub: undefined }, 'it names no account'],
  ['with an empty subject', { sub: '' }, 'it names no account'],
  ['without the requested nonce', { nonce: undefined }, 'another nonce'],
])('refuses a signed token %s', async (_reason, overrides, expectedReason) => {
  const token = signedToken({ ...claims, ...overrides });
  const refused = await verifyIdToken(token, check()).catch((error: unknown) => error);
  expect(errorChainText(refused)).toContain(expectedReason);
});

it('refuses an invalid signature and keeps the verification error as its cause', async () => {
  await expect(verifyIdToken(signedToken(claims, wrongKey), check())).rejects.toMatchObject({
    cause: expect.any(Error),
  });
});

it('refuses a token signed with a key the issuer does not publish', async () => {
  await expect(verifyIdToken(signedToken(claims, undefined, 'unpublished'), check())).rejects.toThrow();
});

it('refuses a token at fractional expiry', async () => {
  const token = signedToken({ ...claims, exp: now + 0.5 });
  await expect(verifyIdToken(token, { ...check(), now: now * 1000 + 500 })).rejects.toThrow();
});

it('keeps signed identity claims out of the reported error chain', async () => {
  const token = signedToken({ ...claims, iss: 'https://other.example.test', sub: 'private-account' });
  const refused = verifyIdToken(token, check());
  await expect(refused).rejects.toHaveProperty('cause');
  await expect(refused).rejects.toSatisfy((error: unknown) => {
    const message = errorChainText(error);
    return message.includes('"iss" claim') && !message.includes('private-account');
  });
});
