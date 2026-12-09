// @vitest-environment node
import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { fixture } from '../host/hostLifecycleHarness';

const models = [
  { id: 'fast', name: 'Fast' },
  { id: 'standard', name: 'Standard' },
  { id: 'thorough', name: 'Thorough' },
];
const result = (using: string) => ok({ kind: 'action', data: { default: 'standard', using, models } });

function dispatch(host: RunningHost, input: { model?: string } = {}) {
  return host.accept(async ({ store, retired }) => {
    const session = createCatalogSession(store, retired);
    try {
      return await session.dispatch({ name: 'Model', input });
    } finally {
      session.dispose();
    }
  });
}

test('lists the models by name without changing the session order and marks the default and in-use model', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    expect(await dispatch(host)).toEqual(result('standard'));
    expect(store.get().models).toEqual([...models].reverse());
    expect(await dispatch(host, { model: 'fast' })).toEqual(result('fast'));
    expect(await dispatch(host)).toEqual(result('fast'));
    expect(store.get().model).toBe('fast');
  }, undefined, (backend) => {
    const services = hostServices(backend);
    return {
      ...services,
      session: {
        ...backend.session,
        async load(options) {
          const loaded = await services.session.load(options);
          return loaded.ok ? ok({ ...loaded.value, models: [...loaded.value.models].reverse() }) : loaded;
        },
      },
    };
  });
});

test('refuses an unknown id, lists the valid ids and leaves the selection in place', async () => {
  await withCatalogHost(async (host) => {
    expect(await dispatch(host, { model: 'Fast' })).toMatchObject({
      ok: false, error: { kind: 'invalid', message: expect.stringContaining('fast, standard, thorough') },
    });
    expect(await dispatch(host)).toEqual(result('standard'));
  });
});

test('the latest local choice survives a restart and does not change another PC on the same folder', async () => {
  await withCatalogHost(async (host, options) => {
    const otherPc = fixture();
    saveSharedFolder(otherPc.install.places().localPath, options.folder);
    const peer = resultValue(await startHost({ ...otherPc, storeServices: hostServices }));
    try {
      expect(await dispatch(host, { model: 'fast' })).toEqual(result('fast'));
      expect(await dispatch(peer, { model: 'fast' })).toEqual(result('fast'));
      expect(await dispatch(host, { model: 'thorough' })).toEqual(result('thorough'));
      expect(await dispatch(peer)).toEqual(result('fast'));
      await host.close();
      const reopened = resultValue(await startHost({ ...options, storeServices: hostServices }));
      try {
        expect(await dispatch(reopened)).toEqual(result('thorough'));
      } finally {
        await reopened.close();
      }
    } finally {
      await peer.close();
    }
  });
});
