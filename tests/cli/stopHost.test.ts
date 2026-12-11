import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { ok } from '../../src/domain/result';
import { setup } from './runnerHarness';

test('stop host uses lifecycle control and never requests a normal connection', async () => {
  const output: string[] = [];
  const restarts: boolean[] = [];
  const deps = {
    home: '/nonexistent',
    pageSize: 25,
    rows: TYPED_NAMES,
    descriptions: describeCatalog(),
    positionals: {},
    io: {
      stdin: new PassThrough(),
      stdout: new PassThrough().on('data', (chunk) => output.push(String(chunk))),
      stderr: new PassThrough(),
    },
    async connect(): Promise<never> {
      throw new Error('Stop must not use connect-or-start.');
    },
    async stopHost(restart: boolean) {
      restarts.push(restart);
      return ok({ host: restart ? 'restarted' : 'stopped' } as const);
    },
  };
  expect(await run({ ...deps, argv: ['stop', 'host', '--help'] })).toBe(0);
  expect(output.pop()).toContain('punchlist stop host [--restart]');
  expect(await run({ ...deps, argv: ['stop', 'host', '--base', '2'] })).toBe(2);
  expect(await run({ ...deps, argv: ['stop', 'host', '--format', 'json'] })).toBe(0);
  expect(JSON.parse(output.pop()!)).toMatchObject({ ok: true, data: { host: 'stopped' } });
  expect(await run({ ...deps, argv: ['stop', 'host', '--restart'] })).toBe(0);
  expect(output.join('')).toContain('The Punchlist host is running after restart.');
  expect(restarts).toEqual([false, true]);
});

test.each([
  ['--base 0', '--base', '0'],
  ['--deal ""', '--deal', ''],
  ['--file ""', '--file', ''],
])('stop host refuses %s without touching lifecycle control', async (_name, flag, value) => {
  const { go, calls } = setup({ rows: TYPED_NAMES, descriptions: describeCatalog() });
  expect(await go('stop', 'host', flag, value)).toBe(2);
  expect(calls).toEqual([]);
});
