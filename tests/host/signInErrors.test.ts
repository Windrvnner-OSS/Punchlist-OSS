// @vitest-environment node
// A sign-in or renewal that fails keeps what the identity provider or the network said (Decision: No error is thrown
// away), with the secrets the request sent removed.
import { describe, expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { control, PROVIDER } from '../../src/control';
import { errorText, ok } from '../../src/domain/result';
import { accountHost, RefreshUnavailable, type AccountFlow } from '../../src/host/accountHost';
import { hostSignIn } from '../../src/host/hostSignIn';
import { chatgptSignIn } from '../../src/host/chatgptSignIn';
import { northSignIn } from '../../src/host/northSignIn';
import * as oauth from '../../src/host/oauth';
import { ISSUED, ISSUER, memoryStore } from './chatgptStandIn';
import { parsedReply, refusedRequest } from '../../src/host/oauth';

it('names the provider, the status and the provider’s own error fields for a refused request', () => {
  const body = { error: 'invalid_grant', error_description: 'The code has expired' };
  const said = `${control.models.service}, HTTP 400, invalid_grant: The code has expired`;
  expect(refusedRequest('The account sign-in refused the token request', 400, body).message).toBe(
    `The account sign-in refused the token request (${said})`,
  );
});

it('reads the error code and message of an error object, and says only the status for any other body', () => {
  const nested = { error: { code: 'refresh_token_reused', message: 'Used already' } };
  const message = refusedRequest('Renewing failed', 401, nested).message;
  expect(message).toContain('HTTP 401, refresh_token_reused: Used already');
  expect(refusedRequest('Renewing failed', 502, undefined).message).toBe(
    `Renewing failed (${control.models.service}, HTTP 502)`,
  );
});

it("reads the error code and message of North's error body, which has no `error` field", () => {
  const body = { error_type: 'rate_limit_error', error_code: 'RATE_LIMITED', message: 'Slow down', status_code: 429 };
  expect(refusedRequest('Renewing failed', 429, body).message).toContain('HTTP 429, RATE_LIMITED: Slow down');
});

it('carries the status and the provider’s error fields on the error, as an OAuth client library does', () => {
  const body = { error: 'invalid_grant', error_description: 'The code has expired' };
  expect(refusedRequest('Refused', 400, body)).toMatchObject({
    status: 400, error: 'invalid_grant', error_description: 'The code has expired',
  });
});

it('removes the secrets the request sent when the provider echoes them', () => {
  const body = { error: 'invalid_grant', error_description: 'bad code abc-123 and verifier v-456' };
  const text = refusedRequest('Refused', 400, body, ['abc-123', 'v-456']).message;
  expect(text).not.toMatch(/abc-123|v-456/);
  expect(text).toContain('invalid_grant');
});

it('keeps the network error that made a renewal unavailable', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
  const unavailable = new RefreshUnavailable(new TypeError('fetch failed', { cause: refused }));
  expect(errorText(unavailable)).toBe(
    'The account sign-in service could not be reached.: fetch failed: connect ECONNREFUSED 127.0.0.1:9',
  );
});

it('keeps what a failed sign-in said in the account’s problem', async () => {
  const flow: AccountFlow = {
    signIn: async () => {
      throw new Error('The account sign-in refused the token request (HTTP 400, invalid_client)');
    },
    hasRefresh: () => false,
    forget: () => undefined,
  };
  const account = accountHost(tokenHolder({ waitMs: 0 }), flow);
  await account.start();
  expect(account.problem()).toBe(
    `Signing in to ${PROVIDER} with the account did not work: `
    + 'The account sign-in refused the token request (HTTP 400, invalid_client)',
  );
  account.close();
});

it('keeps what a failed single sign-on said in its failure', async () => {
  const signin = hostSignIn({
    holder: tokenHolder({ waitMs: 0 }), apiKey: false, validate: async () => ok(undefined),
    browserSignIn: async () => { throw new Error('The identity provider refused the authorization code (HTTP 400)'); },
  });
  expect(await signin.signIn()).toEqual({
    ok: false,
    error: {
      kind: 'failed',
      message: 'Single sign-on did not work: The identity provider refused the authorization code (HTTP 400)',
    },
  });
  signin.close();
});

describe('a sign-in refusal keeps credentials out of every field', () => {
  it('removes a percent-encoded secret from the message and from the provider fields', () => {
    const secret = 'refresh token/with+symbols';
    const body = JSON.stringify({
      error: 'invalid_grant', error_description: `bad ${secret} and ${encodeURIComponent(secret)}`,
    });
    const error = refusedRequest('Renewal failed', 400, body, [secret]) as Error & { error_description?: string };
    expect(JSON.stringify([error.message, error.error_description])).not.toContain('with+symbols');
    expect(JSON.stringify([error.message, error.error_description])).not.toContain('with%2Bsymbols');
  });

  it('keeps a secret out of the parse error of a reply that is not JSON', () => {
    const secret = 'rt-very-secret';
    const error = (() => {
      try {
        parsedReply(`oops ${secret} oops`, 'The account sign-in', [secret]);
      } catch (error) {
        return error;
      }
    })();
    expect(error).toMatchObject({ message: expect.stringContaining('not JSON') });
    expect(errorText(error)).not.toContain(secret);
  });
});

it('both sign-in adapters decode the same refusal once and keep its nested code and message', async () => {
  const raw = '{"error":{"code":"invalid_client","message":"Registration was refused"}}';
  const fetch: typeof globalThis.fetch = async () => new Response(raw, { status: 401 });
  const io = { signal: new AbortController().signal, openBrowser: vi.fn() };
  const { store } = memoryStore({ hostId: 'urn:uuid:test', clientId: ISSUED, refreshToken: 'saved-refresh' });
  const authorize = vi.spyOn(oauth, 'authorize').mockResolvedValue({
    code: 'code', redirectUri: 'http://127.0.0.1:8765/callback', clientId: null,
  });
  const parse = vi.spyOn(JSON, 'parse');
  try {
    const detail = 'HTTP 401, invalid_client: Registration was refused';
    await expect(chatgptSignIn({ issuer: ISSUER, fetch, store }, io)).rejects.toThrow(detail);
    const chatgptReads = parse.mock.calls.filter(([text]) => text === raw).length;
    parse.mockClear();
    const north = northSignIn({ origin: ISSUER, clientId: ISSUED, fetch });
    await expect(north.signIn(io)).rejects.toThrow(detail);
    expect([chatgptReads, parse.mock.calls.filter(([text]) => text === raw).length]).toEqual([1, 1]);
  } finally {
    parse.mockRestore();
    authorize.mockRestore();
  }
});
