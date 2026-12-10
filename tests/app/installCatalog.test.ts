// @vitest-environment node
import { inspect } from 'node:util';
import { afterEach, expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { SERVICE } from '../../src/control';
import { fail, ok, resultValue } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import { withCatalogHost } from '../host/dispatchCatalogFixture';

afterEach(() => vi.restoreAllMocks());

const contexts = [{ kind: 'outside' }, { kind: 'outside' }] as const;

test.each(contexts)('SignIn keeps credentials out of $kind replies and diagnostics', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const key = 'sk-test-CANARY';
  const request = { name: 'SignIn', input: { key } };
  const failures = [
    { kind: 'invalid', message: `${SERVICE} didn’t accept that key.`, cause: '***', fields: { key: '***' } },
    { kind: 'unreachable', message: `${SERVICE} can’t be reached.`, cause: '***' },
    { kind: 'failed', message: `${SERVICE} couldn’t check that key.`, cause: '***' },
  ];
  // Even an adapter that includes the key in its return value must not expose it through the catalog.
  const paste = vi.fn().mockResolvedValueOnce(fail({ kind: 'invalid', message: key, fields: { key } }))
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: key }))
    .mockRejectedValueOnce(new Error(key))
    .mockResolvedValueOnce(ok(key));
  const status = { signedIn: true, waiting: false, sso: true, apiKey: true };
  const signin = { paste, status: async () => ok(status), signIn: vi.fn().mockResolvedValue(ok(key)) };

  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const session = createCatalogSession(store);
    try {
      const journal = resultValue(await backend.repo.list('op'));
      const catalog = session.describe();
      expect(catalog.map(({ name }) => name)).toContain(request.name);
      const results = [];
      for (const input of [{ key, scope: 'install' }, { key, [key]: true }]) {
        const result = await session.dispatch({ ...request, input });
        expect(result).toEqual(fail({ kind: 'invalid', message: 'Invalid sign-in input.' }));
        results.push(result);
      }
      expect(paste).not.toHaveBeenCalled();

      for (const failure of failures) {
        const result = await session.dispatch(request);
        expect(result).toEqual({ ok: false, error: failure });
        results.push(result);
      }
      const success = ok({ kind: 'action', data: status });
      const keyResult = await session.dispatch(request);
      const ssoResult = await session.dispatch({ name: request.name, input: { sso: true } });
      expect(keyResult).toEqual(success);
      expect(ssoResult).toEqual(success);
      expect(paste.mock.calls).toEqual([[key], [key], [key], [key]]);
      const journalAfter = resultValue(await backend.repo.list('op'));
      const diagnostics = inspect([errors.mock.calls, warnings.mock.calls], { depth: null });
      const exposed = [results, keyResult, ssoResult, catalog, diagnostics, store.get().ui.toasts, journalAfter];
      expect(JSON.stringify(exposed)).not.toContain(key);
      expect(journalAfter).toEqual(journal);
    } finally {
      session.dispose();
    }
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
});
