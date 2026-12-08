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

test('a terminal that hangs up while raw mode is restored cancels once, with no unhandled error', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  // restoring a hung-up terminal fails the way a real tty does: an error event, not a throw
  Object.assign(input, {
    setRawMode: (raw: boolean) => {
      if (!raw) setImmediate(() => input.emit('error', new Error('setRawMode EIO')));
      return input;
    },
  });
  const reading = readSecret(input, new PassThrough(), 'Key: ');
  input.end();
  expect(await reading).toMatchObject({ ok: false, error: { reason: 'canceled' } });
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('a terminal that cannot enter raw mode cancels the prompt with the real error text', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {
      throw new Error('setRawMode EIO');
    },
  });
  expect(await readSecret(input, new PassThrough(), 'Key: ')).toMatchObject({
    ok: false, error: { reason: 'canceled', message: expect.stringContaining('setRawMode EIO') },
  });
});

test('an error restoring the terminal after the prompt ended is written out, not dropped', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  Object.assign(input, {
    setRawMode: (raw: boolean) => {
      if (!raw) setImmediate(() => input.emit('error', new Error('setRawMode EIO while restoring terminal')));
      return input;
    },
  });
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (chunk) => written.push(String(chunk)));
  const reading = readSecret(input, output, 'Key: ');
  input.end();
  await reading;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(written.join('')).toContain('setRawMode EIO while restoring terminal');
});

test('a key prompt whose text never reached the person is canceled, not answered', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
  const unseen = { write: () => true, delivered: async () => false };
  const reading = readSecret(input, unseen, 'Key: ');
  input.write('sk-typed-blind\r');
  expect(await reading).toMatchObject({ ok: false, error: { reason: 'canceled' } });
});

test('a terminal that closed while the prompt was being delivered cancels instead of waiting forever', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
  const output = { write: () => true, delivered: async () => { input.destroy(); return true; } };
  expect(await readSecret(input, output, 'Key: ')).toMatchObject({ ok: false, error: { reason: 'canceled' } });
});
