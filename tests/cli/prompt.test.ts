// @vitest-environment node
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { readSecret } from '../../src/cli/prompt';

function streams(tty: boolean) {
  const input = Object.assign(new PassThrough(), { isTTY: tty, setRawMode: () => input });
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (chunk) => written.push(String(chunk)));
  return { input, output, written };
}

test('a terminal key is read until Enter and never echoed', async () => {
  const { input, output, written } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('sk-abc');
  input.write('\r');
  expect(await reading).toEqual({ ok: true, value: 'sk-abc' });
  expect(written.join('')).toBe('Key: \n');
});

test('Backspace removes one character', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('abx\u007fc\n');
  expect(await reading).toEqual({ ok: true, value: 'abc' });
});

test('Ctrl-C cancels', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('ab\u0003');
  expect(await reading).toMatchObject({ ok: false, error: { message: expect.stringContaining('canceled') } });
});

test('piped input is read whole and loses only its line ending, including a Windows one', async () => {
  const { input, output, written } = streams(false);
  const reading = readSecret(input, output, 'Key: ');
  input.end('sk-abc\r\n');
  expect(await reading).toEqual({ ok: true, value: 'sk-abc' });
  expect(written.join('')).toBe('');
});

test('an empty key is refused', async () => {
  const { input, output } = streams(false);
  const reading = readSecret(input, output, 'Key: ');
  input.end('\n');
  expect(await reading).toMatchObject({ ok: false, error: { kind: 'invalid' } });
});
