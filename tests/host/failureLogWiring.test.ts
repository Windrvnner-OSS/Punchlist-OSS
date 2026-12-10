// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { ListFailures } from '../../src/app/actions/readFailures';
import { recordFailure } from '../../src/app/failureLog';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const line = { at: '2026-12-07T10:00:00Z', what: 'draft', id: 'q_1', cause: 'HTTP 429: rate limit' };

test('a failure recorded on a running host is listed, and the preferences never hold it', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    expect(recordFailure(store.services.failures, line)).toEqual({ ok: true, value: undefined });
    expect(await ListFailures.run(store, {})).toEqual({ ok: true, value: [line] });
    expect(store.services.local.read('failure-log')).toBeNull();
  });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
