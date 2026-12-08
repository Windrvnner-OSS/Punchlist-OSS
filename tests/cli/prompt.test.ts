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

test('Ctrl-D on an empty line cancels, as end of input does at a terminal prompt', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('\u0004');
  expect(await reading).toMatchObject({ ok: false, error: { kind: 'invalid', reason: 'canceled' } });
});

test('Ctrl-D after some typing is ignored, so the key can still be finished', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('ab\u0004c\r');
  expect(await reading).toEqual({ ok: true, value: 'abc' });
});

test('a terminal that closes mid-prompt cancels instead of leaving the program waiting', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.end();
  expect(await reading).toMatchObject({ ok: false, error: { reason: 'canceled' } });
});

test('a terminal read error cancels and keeps the error text', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.destroy(new Error('read EIO'));
  expect(await reading).toMatchObject({
    ok: false, error: { reason: 'canceled', message: expect.stringContaining('read EIO') },
  });
});

test('Ctrl-C cancels with the same reason', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('\u0003');
  expect(await reading).toMatchObject({ ok: false, error: { reason: 'canceled' } });
});
