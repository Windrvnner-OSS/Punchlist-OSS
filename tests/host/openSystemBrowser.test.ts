import { afterEach, expect, it, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
import { openSystemBrowser } from '../../src/host/openSystemBrowser';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

const address = 'https://example.com/authorize?state=example';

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
  const addressWithClient = `${address}&client_id=example`;

  await openSystemBrowser(addressWithClient);

  expect(execFile).toHaveBeenCalledExactlyOnceWith(opener, [...prefix, addressWithClient], { windowsHide: true },
    expect.any(Function));
});

it('rejects non-web schemes before starting a process', async () => {
  await expect(openSystemBrowser('file:///tmp/example')).rejects.toThrow('must be an HTTP or HTTPS URL');
  expect(execFile).not.toHaveBeenCalled();
});

it('keeps the launcher\'s own error but never repeats the authorization URL', async () => {
  const text = `Command failed: xdg-open ${address}\nxdg-open: no method available`;
  const failure = Object.assign(new Error(text), { code: 'ENOENT' });
  execFile.mockImplementation((_file, _args, _options, done) => done(failure));
  const error = (await openSystemBrowser(address).catch((caught: Error) => caught)) as Error;
  const redacted = 'Command failed: xdg-open [address]\nxdg-open: no method available';
  expect(errorText(error)).toBe(`The system browser could not be opened: ${redacted}`);
  expect(error.cause).toMatchObject({ message: redacted, code: 'ENOENT' });
  expect(errorText(error)).not.toContain(address);
});

it('keeps nested launcher diagnostics and redacts the authorization URL from the whole chain', async () => {
  const failure = new Error('launcher refused', { cause: new Error(`opener could not read ${address}`) });
  execFile.mockImplementation((_file, _args, _options, done) => done(failure));

  await expect(openSystemBrowser(address)).rejects.toMatchObject({
    message: 'The system browser could not be opened',
    cause: { message: 'launcher refused: opener could not read [address]' },
  });
});

it('redacts an encoded authorization URL in the launcher diagnostic', async () => {
  const encoded = encodeURIComponent(address);
  execFile.mockImplementation((_file, _args, _options, done) => done(new Error(`failed to open ${encoded}`)));

  await expect(openSystemBrowser(address)).rejects.toMatchObject({
    cause: { message: 'failed to open [address]' },
  });
});
