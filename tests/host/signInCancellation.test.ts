// @vitest-environment node
import { expect, it } from 'vitest';
import { tokenHolder } from '../../src/backend/signInToken';
import { ok } from '../../src/domain/result';
import { hostSignIn } from '../../src/host/hostSignIn';
import { deferred } from '../fixtures/deferred';

it('cancels the browser operation when the initiating sign-in request aborts', async () => {
  const opened = deferred<AbortSignal>();
  const holder = tokenHolder({ waitMs: 0 });
  const signin = hostSignIn({
    holder, apiKey: false, validate: async () => ok(undefined),
    browserSignIn: async ({ signal }) => {
      opened.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const controller = new AbortController();
  const login = signin.signIn(controller.signal);
  try {
    const signal = await opened.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    expect(await login).toMatchObject({ ok: false });
    expect(holder.signedIn()).toBe(false);
  } finally {
    signin.close();
  }
});
