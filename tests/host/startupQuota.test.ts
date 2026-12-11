import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { nodeSession } from '../../src/backend/session';
import { composeBackend } from '../../src/backend/compose';
import { quotaFailure } from '../../src/backend/modelError';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { render } from '../../src/cli/output';
import { Mem } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { base, fakeTime, fixture } from './hostLifecycleHarness';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

test('startup shows a spend cap immediately and the existing outage probe can carry on after it clears', async () => {
  const options = fixture();
  const config = options.backendOptions(options.folder);
  const models = config.service.models.bind(config.service);
  const first = 'The account spend limit is reached. Resets Monday at 09:00 UTC.';
  const later = 'The account spend limit is reached. Resets Tuesday at 10:00 UTC.';
  const detail = 'Provider detail: retry after reset.';
  const diagnostic = (body: string) => `fixture (fixture-model): ${body}: ${detail}`;
  let refusal = first;
  let attempts = 0;
  config.service.models = async () => {
    attempts += 1;
    if (refusal === 'offline') throw new Error('connection refused');
    if (!refusal) return models();
    throw Object.assign(quotaFailure('openai', 429, 'insufficient_quota', refusal)!, {
      provider: 'fixture', model: 'fixture-model', cause: new Error(detail),
    });
  };
  const backend = composeBackend(config);
  const time = fakeTime(base);
  const services = { ...hostServices(backend), local: new MemoryLocal() };
  const runtime = createFolderRuntime(options.folder, backend, services, time);
  try {
    const { store } = runtime;
    expect(await runtime.ready()).toMatchObject({ ok: true });
    expect(store.get().boot).toEqual({ stage: 'ready' });
    const catalog = createCatalogSession(store);
    const status = await catalog.dispatch({ name: 'AppStatus', input: {} });
    expect(status).toMatchObject({ ok: true, value: { data: {
      connection: { down: true, modelWhy: diagnostic(first) },
    } } });
    expect(render('status', null, status, 'text').text).toContain(diagnostic(first));
    expect(await catalog.dispatch({ name: 'ListDeals', input: {} })).toMatchObject({ ok: true });
    expect(attempts).toBe(1);

    refusal = later;
    time.advance(10_000);
    await vi.waitFor(() => expect(store.get().net.modelWhy).toBe(diagnostic(later)));
    expect(attempts).toBe(2);

    refusal = 'offline';
    await store.probeOnce();
    expect(store.get().net.modelWhy).toContain('connection refused');
    expect(store.get().net.down).toBe(true);

    refusal = '';
    await store.probeOnce();
    expect(store.get().boot).toEqual({ stage: 'ready' });
    expect(store.get().net).toEqual({ down: false });
    const recovered = await catalog.dispatch({ name: 'AppStatus', input: {} });
    expect(recovered).toMatchObject({ ok: true, value: { data: {
      models: expect.arrayContaining([expect.objectContaining({ name: 'Standard' })]),
      notices: expect.arrayContaining([expect.objectContaining({ text: 'Connected again' })]),
    } } });
    expect(store.get().user?.name).toBe('Test user');
  } finally {
    await runtime.close();
  }
});

test('the folder runtime becomes ready after a silent model listing hits its deadline', async () => {
  const options = fixture();
  const config = options.backendOptions(options.folder);
  config.service.models = () => new Promise(() => {});
  const backend = composeBackend(config);
  const session = nodeSession({ service: config.service, local: new Mem(), waitMs: 10, signedIn: config.user });
  const services = { ...hostServices(backend), local: new MemoryLocal(), session };
  const runtime = createFolderRuntime(options.folder, backend, services, fakeTime(base));
  try {
    expect(await runtime.ready()).toMatchObject({ ok: true });
    expect(runtime.store.get().net).toMatchObject({ down: true, modelWhy: expect.stringContaining('no answer yet') });
  } finally {
    await runtime.close();
  }
});
