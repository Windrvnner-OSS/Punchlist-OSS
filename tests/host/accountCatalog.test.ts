// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { ok } from '../../src/domain/result';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostSetup } from '../../src/host/hostSetup';
import { deferred } from '../fixtures/deferred';

const place = { get: async () => ok({ path: null, found: [], suggested: null }), use: async () => ok(undefined) };

it('keeps what the identity provider said in a sign-in failure', async () => {
  const signin = hostSignIn({
    holder: tokenHolder({ waitMs: 0 }), apiKey: false, validate: async () => ok(undefined),
    browserSignIn: async () => { throw new Error('The provider refused the sign-in (HTTP 400, invalid_client)'); },
  });
  const setup = hostSetup({ signin, place });
  const result = await setup({ method: 'catalog.dispatch', payload: { name: 'SignIn', input: { sso: true } } });
  const message = 'Single sign-on did not work: The provider refused the sign-in (HTTP 400, invalid_client)';
  expect(result).toEqual({ ok: false, error: { kind: 'failed', message } });
  signin.close();
});

it('cancels sign-in when the requesting client disconnects so the next client can sign in', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  const opened = deferred<AbortSignal>();
  const signin = hostSignIn({
    holder, apiKey: false, validate: async () => ok(undefined),
    browserSignIn: vi.fn().mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
      opened.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }).mockResolvedValue({ token: 'replacement', kind: 'sso' }),
  });
  const setup = hostSetup({ signin, place });
  const request = { method: 'catalog.dispatch' as const, payload: { name: 'SignIn', input: { sso: true } } };
  const controller = new AbortController();
  const login = setup(request, controller.signal);
  const signal = await opened.promise;
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await login).toMatchObject({ ok: false });
  expect(await setup(request)).toMatchObject({ ok: true, value: { data: { signedIn: true } } });
  expect(await holder.get()).toBe('replacement');
  signin.close();
});

