import { afterEach, expect, test, vi } from 'vitest';
import type { Install } from '../../src/host/install';

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.doUnmock('node:fs/promises');
  vi.doUnmock('../../src/host/windowsHostKey');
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

test('a read that finishes after its bound starts no PowerShell child', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let release!: (path: string) => void;
  const file = {
    stat: async () => ({ isFile: () => true, size: 3 }),
    read: async (bytes: Buffer) => { bytes.fill(1); return { bytesRead: 3 }; },
    close: async () => undefined,
  };
  vi.doMock('node:fs/promises', () => ({
    realpath: () => new Promise<string>((resolve) => { release = resolve; }),
    open: async () => file,
  }));
  const unprotect = vi.fn(async () => Buffer.alloc(32));
  vi.doMock('../../src/host/windowsHostKey', async (original) => ({
    ...(await original<typeof import('../../src/host/windowsHostKey')>()),
    windowsHostKey: unprotect,
  }));
  const { readPublicHostKey } = await import('../../src/host/publicHostKey');
  const { KEY_RUN_MS } = await import('../../src/host/windowsHostKey');
  const install = { home: 'C:\\unreachable', platform: 'win32' } as unknown as Install;
  const settled = readPublicHostKey(install, 'install id').catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(KEY_RUN_MS);
  await settled;
  release('C:\\unreachable');
  await vi.advanceTimersByTimeAsync(0);
  expect(unprotect).not.toHaveBeenCalled();
});
