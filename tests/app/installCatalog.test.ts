// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok, resultValue } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';

afterEach(() => vi.restoreAllMocks());

test('only a trusted window can submit a key and the failure drops credential-bearing details', async () => {
  const errors = vi.spyOn(console, 'error');
  const warnings = vi.spyOn(console, 'warn');
  const key = 'synthetic-credential-sentinel';
  const request = { name: 'UseApiKey', input: { key } };
  const paste = vi.fn().mockResolvedValueOnce(fail({ kind: 'invalid', message: key, fields: { key } }))
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: key }))
    .mockImplementationOnce(() => { throw new Error(key); })
    .mockResolvedValueOnce(ok(key));
  const signin = { paste, status: vi.fn(), signIn: vi.fn().mockResolvedValue(ok(key)) };
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const outside = createCatalogSession(store, { kind: 'outside' });
    const journal = resultValue(await backend.repo.list('op'));
    expect(await outside.dispatch({ ...request, ...{ scope: 'window' } })).toMatchObject({ ok: false });
    expect(outside.describe().map(({ name }) => name)).not.toContain(request.name);
    expect(paste).not.toHaveBeenCalled();
    expect(await window.dispatch({ ...request, input: { key, scope: 'install' } })).toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
    expect(paste).not.toHaveBeenCalled();
    const malformed = await window.dispatch({ ...request, input: { key, [key]: true } });
    expect(JSON.stringify(malformed)).not.toContain(key);

    const results = [];
    for (const kind of ['invalid', 'unreachable', 'failed']) {
      const result = await window.dispatch(request);
      results.push(result);
      expect(result).toMatchObject({ ok: false, error: { kind } });
    }
    results.push(await window.dispatch(request));
    expect(results.at(-1)).toEqual(ok({ kind: 'action', data: undefined }));
    expect(await window.dispatch({ name: 'StartSso', input: {} })).toEqual(
      ok({ kind: 'action', data: undefined }),
    );
    expect(paste.mock.calls).toEqual([[key], [key], [key], [key]]);
    const journalAfter = await backend.repo.list('op');
    const diagnostics = [errors.mock.calls, warnings.mock.calls].map((calls) => calls.flat().map(String));
    expect(JSON.stringify([results, diagnostics, store.get().ui.toasts, journalAfter])).not.toContain(key);
    expect(resultValue(journalAfter)).toEqual(journal);
    window.dispose();
    outside.dispose();
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
});
