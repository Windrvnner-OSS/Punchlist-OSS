// @vitest-environment node
import { expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { tokenHolder } from '../../src/backend/signInToken';
import { errorChainText } from '../../src/domain/result';
import { fakeApi } from './claudeStandIn';

const refusedKey = 'fixture-rejected-key';
const unavailable = 'No credential is available';
const originalCause = new Error('The sign-in window was closed');
const failedWait = Object.freeze(Object.assign(new Error(unavailable, { cause: originalCause }), {
  code: 'sign-in-required',
}));

it.each([
  { kind: 'a non-Error', waitError: unavailable },
  { kind: 'an Error with a cause', waitError: failedWait, causeText: originalCause.message },
])('keeps the credential refusal when the replacement wait throws $kind', async ({ waitError, causeText }) => {
  let wasRefused = false;
  const api = fakeApi([{
    status: 401,
    body: { type: 'error', error: { type: 'authentication_error', message: `Invalid key ${refusedKey}` } },
  }]);
  const service = claudeService({
    fetch: api.fetch,
    maxRetries: 0,
    key: {
      refused: (key) => { wasRefused = key === refusedKey; },
      get: async () => {
        if (wasRefused) throw waitError;
        return refusedKey;
      },
    },
  });

  const thrown: unknown = await service.complete({ model: 'fast', prompt: 'q' }).catch((error) => error);
  const text = errorChainText(thrown);
  expect(text).toMatch(/401.*Invalid key \*\*\*/);
  expect(text).not.toContain(refusedKey);
  expect(text).toContain(unavailable);
  if (causeText) {
    expect(text).toContain(causeText);
    expect(thrown).toHaveProperty('code', 'sign-in-required');
  }
  expect(thrown).toHaveProperty('cause', waitError);
  expect(api.sent).toHaveLength(1);
});

it('retains the signed-out marker from the real token holder after a credential refusal', async () => {
  const api = fakeApi([{
    status: 401,
    body: { type: 'error', error: { type: 'authentication_error', message: 'The credential was refused' } },
  }]);
  const service = claudeService({
    fetch: api.fetch, maxRetries: 0, key: tokenHolder({ token: refusedKey, waitMs: 0 }),
  });
  const thrown: unknown = await service.complete({ model: 'fast', prompt: 'q' }).catch((error) => error);
  expect(thrown).toMatchObject({ code: 'unreachable', signedOut: true, cause: { signedOut: true } });
  expect(errorChainText(thrown)).toContain('401');
});
