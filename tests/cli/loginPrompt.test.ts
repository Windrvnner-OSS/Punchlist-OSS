// @vitest-environment node
import { expect, test } from 'vitest';
import { setup } from './runnerHarness';

test('the key prompt never goes to stdout under --format json', async () => {
  const { go, out } = setup({
    tty: true,
    stderrTty: false,
    stdoutTty: true,
    stdin: 'sk-x\n',
  });
  expect(await go('login', '--format', 'json')).toBe(2);
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: false });
  expect(out.join('')).not.toContain('API key:');
});

test('an interactive JSON login keeps the key prompt off stdout and still signs in', async () => {
  const { go, calls, out, err } = setup({
    tty: true,
    stderrTty: true,
    stdoutTty: true,
    stdin: 'sk-secrt\x1b[Det\b\n',
  });
  expect(await go('login', '--format', 'json')).toBe(0);
  expect(calls.at(-1)).toEqual({
    name: 'SignIn',
    input: { key: 'sk-secret' },
  });
  expect(JSON.parse(out.join(''))).toMatchObject({ ok: true });
  expect(out.join('')).not.toContain('API key:');
  expect(err.join('')).toContain('API key:');
  expect([...out, ...err].join('')).not.toContain('sk-secr');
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
          kind: 'invalid',
          message: 'The provider refused the key',
          fields: {
            key: 'Refused',
            [`echoed-${secret}`]: `Provider echoed ${secret}`,
          },
        },
      };
    },
  });
  expect(await go('login', '--format', format)).toBe(1);
  const output = [...out, ...err].join('');
  expect(output).toContain('Provider echoed');
  expect(output).not.toContain(secret);
});

test.each(['text', 'json'])('login redacts a callback echoed in nested failure details in %s', async (format) => {
  const address = 'http://127.0.0.1/callback?code=fixture-private&state=fixture-state';
  const { go, out, err } = setup({
    stdin: `${address}\n`,
    reply({ input }) {
      if (!input || typeof input !== 'object' || !('callback' in input)) return undefined;
      return {
        ok: false,
        error: {
          kind: 'rejected',
          message: 'Sign-in refused',
          reason: 'ambiguous',
          matches: [
            {
              id: 'fixture',
              name: `Provider echoed ${address}`,
            },
            {
              id: 'code',
              name: 'Code fixture-private',
            },
            {
              id: 'state',
              name: 'State fixture-state',
            },
          ],
        },
      };
    },
  });
  expect(await go('login', '--callback', '--format', format)).toBe(1);
  const output = [...out, ...err].join('');
  expect(output).toContain('Provider echoed ***');
  expect(output).toContain('Code ***');
  expect(output).toContain('State ***');
  expect(output).not.toContain('fixture-private');
  expect(output).not.toContain('fixture-state');
});

async function rejectedLogin(method: string, secret: string, message: string, cause: string) {
  const { go, out } = setup({
    stdin: `${secret}\n`,
    reply: (request) => method in (request.input as object)
      ? { ok: false, error: { kind: 'failed', message, cause } }
      : undefined,
  });
  expect(await go('login', '--format', 'json', ...(method === 'callback' ? ['--callback'] : []))).toBe(1);
  return out.join('');
}

test.each(['key', 'callback'])('login masks the URI-encoded %s in both failure fields', async (method) => {
  const secret = 'fake + café';
  const encoded = encodeURIComponent(secret);
  const output = await rejectedLogin(method, secret, `message ${encoded}`, `cause ${encoded}`);
  expect(output).not.toContain(encoded);
  expect(output).toContain('message ***');
  expect(output).toContain('cause ***');
});

const generatedSecrets = Array.from({ length: 300 }, (_, index) => `fake ${index} + café/${index % 7}&=?`);

test.each(generatedSecrets)('login masks the URI- and form-encoded spellings of %s', async (secret) => {
  const encoded = encodeURIComponent(secret);
  const form = new URLSearchParams({ secret }).toString().slice('secret='.length);
  const output = await rejectedLogin('key', secret, `message ${encoded} ${form}`, `cause ${secret} ${form}`);
  expect(output).not.toContain(encoded);
  expect(output).not.toContain(secret);
  expect(output).not.toContain(form);
});
