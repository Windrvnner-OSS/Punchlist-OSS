import { afterEach, expect, it, vi } from 'vitest';
import { openSystemBrowser } from '../../src/host/openSystemBrowser';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  execFile.mockReset();
});

it.each([
  ['linux', 'xdg-open', []],
  ['darwin', 'open', []],
  ['win32', 'rundll32.exe', ['url.dll,FileProtocolHandler']],
] as const)('opens the authorization URL as an argument on %s', async (os, opener, prefix) => {
  Object.defineProperty(process, 'platform', { ...platform, value: os });
  execFile.mockImplementation((_file, _args, _options, done) => done(null));
  const address = 'https://example.com/authorize?state=example&client_id=example';

  await openSystemBrowser(address);

  expect(execFile).toHaveBeenCalledExactlyOnceWith(opener, [...prefix, address], { windowsHide: true },
    expect.any(Function));
});

it('rejects non-web schemes before starting a process', async () => {
  await expect(openSystemBrowser('file:///tmp/example')).rejects.toThrow('must be an HTTP or HTTPS URL');
  expect(execFile).not.toHaveBeenCalled();
});

it('does not repeat the authorization URL from the OS launch error', async () => {
  const address = 'https://example.com/authorize?state=example';
  execFile.mockImplementation((_file, _args, _options, done) => done(new Error(address)));
  await expect(openSystemBrowser(address)).rejects.toEqual(new Error('The system browser could not be opened.'));
});
