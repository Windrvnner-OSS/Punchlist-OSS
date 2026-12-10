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

test.each(['key', 'callback'])('login masks the URI-encoded %s in both failure fields', async (method) => {
  const secret = 'fake + café';
  const encoded = encodeURIComponent(secret);
  const { go, out } = setup({
    stdin: `${secret}\n`,
    reply: (request) => method in (request.input as object)
      ? { ok: false, error: { kind: 'failed', message: `message ${encoded}`, cause: `cause ${encoded}` } }
      : undefined,
  });
  expect(await go('login', '--format', 'json', ...(method === 'callback' ? ['--callback'] : []))).toBe(1);
  const output = out.join('');
  expect(output).not.toContain(encoded);
  expect(output).toContain('message ***');
  expect(output).toContain('cause ***');
});

const generatedSecrets = Array.from({ length: 300 }, (_, index) => `fake ${index} + café/${index % 7}&=?`);

test.each(generatedSecrets)('login masks the URI- and form-encoded spellings of %s', async (secret) => {
  const encoded = encodeURIComponent(secret);
  const form = new URLSearchParams({ secret }).toString().slice('secret='.length);
  const { go, out } = setup({
    stdin: `${secret}\n`,
    reply: (request) => 'key' in (request.input as object)
      ? {
        ok: false,
        error: { kind: 'failed', message: `message ${encoded} ${form}`, cause: `cause ${secret} ${form}` },
      }
      : undefined,
  });
  expect(await go('login', '--format', 'json')).toBe(1);
  const output = out.join('');
  expect(output).not.toContain(encoded);
  expect(output).not.toContain(secret);
  expect(output).not.toContain(form);
});
