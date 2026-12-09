import { afterEach, expect, test, vi } from 'vitest';
import type { Install } from '../../src/host/install';

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.doUnmock('node:fs/promises');
});

test('a local key read that never returns ends after its own bound with the reason', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.doMock('node:fs/promises', () => ({ realpath: () => new Promise(() => undefined), open: vi.fn() }));
  const { readPublicHostKey } = await import('../../src/host/publicHostKey');
  const { KEY_RUN_MS } = await import('../../src/host/windowsHostKey');
  const install = { home: '/unreachable', platform: 'linux' } as unknown as Install;
  const settled = readPublicHostKey(install, 'install id').catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(KEY_RUN_MS);
  expect(await settled).toMatchObject({ message: expect.stringContaining('took longer than') });
});
