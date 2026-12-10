// @vitest-environment node
import { expect, test } from 'vitest';
import { setup } from './runnerHarness';

test('the key prompt never goes to stdout under --format json', async () => {
  const { go, out } = setup({ tty: true, stderrTty: false, stdoutTty: true, stdin: 'sk-x\n' });
  expect(await go('login', '--format', 'json')).toBe(2);
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: false });
  expect(out.join('')).not.toContain('API key:');
});

test('an interactive JSON login keeps the key prompt off stdout and still signs in', async () => {
  const { go, calls, out, err } = setup({ tty: true, stderrTty: true, stdoutTty: true, stdin: 'sk-x\n' });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'SignIn', input: { key: 'sk-x' } });
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
  expect(out.join('')).not.toContain('API key:');
  expect(err.join('')).toContain('API key:');
});

test.each(['text', 'json'])('login redacts a key echoed in secondary validation detail in %s', async (format) => {
  const secret = 'sk-fixture-private';
  const { go, out, err } = setup({
    stdin: `${secret}\n`,
    reply({ input }) {
      if (!input || typeof input !== 'object' || !('key' in input) || input.key !== secret) return undefined;
      return {
        ok: false,
        error: {
          kind: 'invalid', message: 'The provider refused the key',
          fields: { key: 'Refused', [`echoed-${secret}`]: `Provider echoed ${secret}` },
        },
      };
    },
  });
  expect(await go('login', '--format', format)).toBe(1);
  const output = [...out, ...err].join('');
  expect(output).toContain('Provider echoed');
  expect(output).not.toContain(secret);
});
