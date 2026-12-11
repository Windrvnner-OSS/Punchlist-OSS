// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { ListFailures } from '../../src/app/actions/readFailures';
import { recordFailure } from '../../src/app/failureLog';
import { failureLog } from '../../src/backend/failureLog';
import { sweepAtStart } from '../../src/backend/startSweep';
import { memoryFolder } from '../adapters/memoryFolder';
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
test('startup sweep reports both failures to stderr without appending again', async () => {
  const where = fs.realpathSync.native(process.cwd());
  const sweepError = new Error('Cannot inspect leftovers', { cause: new Error('EACCES: accès refusé') });
  const readdir = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(sweepError).mockResolvedValue([]);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const folder = memoryFolder();
  const append = vi.spyOn(folder, 'append').mockImplementation(() => {
    throw new Error('Write refused', { cause: new Error('ENOSPC: no space left on device') });
  });
  try {
    await sweepAtStart({
      localPath: where, workPath: where, sharedPath: `${where}.team`, installId: 'install',
      failures: failureLog(folder), clock: () => 'now', stop: new AbortController().signal,
    });
    expect(append).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    const output = stderr.mock.calls[0]?.join(' ');
    expect(output).toContain('Write refused: ENOSPC: no space left on device');
    expect(output).toContain(`sweep leftovers ${where} Cannot inspect leftovers: EACCES: accès refusé`);
  } finally {
    stderr.mockRestore();
    readdir.mockRestore();
  }
});
