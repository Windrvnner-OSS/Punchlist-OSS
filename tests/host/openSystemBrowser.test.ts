import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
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

it('keeps the launcher\'s own error but never repeats the authorization URL', async () => {
  const address = 'https://example.com/authorize?state=fixture-state&code=fixture-code';
  const text = `Command failed: xdg-open ${address}\nxdg-open: no method available`;
  const nested = new Error('Child failed with fixture-state and fixture-code');
  const failure = Object.assign(new Error(text, { cause: nested }), {
    code: 'ENOENT', errno: -2, syscall: 'spawn xdg-open', stdout: 'raw launcher output', stderr: address,
  });
  execFile.mockImplementation((_file, _args, _options, done) => done(failure));
  const error = (await openSystemBrowser(address).catch((caught: Error) => caught)) as Error;
  const redacted = 'Command failed: xdg-open [address]\nxdg-open: no method available';
  expect(errorText(error)).toBe(
    `The system browser could not be opened: ${redacted}: Child failed with *** and ***`,
  );
  expect(error.cause).toMatchObject({ message: redacted, code: 'ENOENT', errno: -2, syscall: 'spawn xdg-open' });
  expect(error.cause).not.toBe(failure);
  expect((error.cause as Error).cause).not.toBe(nested);
  expect(error.cause).not.toHaveProperty('stdout');
  expect(error.cause).toHaveProperty('stderr', '[address]');
  expect(errorText(error)).not.toContain(address);
});

it.skipIf(process.platform !== 'linux')('keeps the launcher stderr after redacting sign-in secrets', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'punchlist-browser-'));
  const detail = 'No browser available: fixture failure';
  const address = 'http://127.0.0.1:8765/callback?state=fixture-state&token=fixture-token';
  try {
    await writeFile(join(folder, 'xdg-open'), [
      '#!/bin/sh',
      `printf '%s\\n' '${detail}' "$1" 'fixture-state fixture-token' >&2`,
      'exit 1',
    ].join('\n'), { mode: 0o755 });
    const { execFile: runFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const run = promisify(runFile);
    execFile.mockImplementation((file, args, options, done) =>
      run(file, args, { ...options, env: { ...process.env, PATH: folder } }).then(
        (result) => done(null, result.stdout, result.stderr),
        (error: unknown) => done(error),
      ));

    const error = await openSystemBrowser(address).catch((caught: unknown) => caught);
    const causeText = errorText((error as Error).cause);
    expect(causeText).toContain(detail);
    expect(error).toMatchObject({ cause: { code: 1, stderr: `${detail}\n[address]\n*** ***\n` } });
    for (const secret of [address, 'fixture-state', 'fixture-token']) {
      expect(causeText).not.toContain(secret);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('keeps stderr when the generated message ends with exactly the stderr field', async () => {
  const address = 'https://example.com/authorize?state=fixture-state';
  const cmd = `xdg-open ${address}`;
  const stderr = 'No browser available: fixture failure\n';
  const failure = Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), { cmd, code: 1, stderr });
  execFile.mockImplementation((_file, _args, _options, done) => done(failure));

  const error = await openSystemBrowser(address).catch((caught: unknown) => caught);
  expect(errorText((error as Error).cause)).toContain(stderr.trim());
});
