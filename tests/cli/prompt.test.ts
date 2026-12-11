// @vitest-environment node
import { deferred } from '../fixtures/deferred';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { readSecret } from '../../src/cli/prompt';

function streams(tty: boolean, isRaw = false) {
  const input = Object.assign(new PassThrough(), {
    isTTY: tty,
    isRaw,
    setRawMode(raw: boolean) {
      this.isRaw = raw;
      return this;
    },
  });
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
  expect(await reading).toEqual({
    ok: true,
    value: 'sk-abc',
  });
  expect(written.join('')).toBe('Key: \n');
  expect(input.isRaw).toBe(false);
});

test.each([
  {
    chunks: ['ac', '\x1b', '[', 'D', 'b\r'],
    key: 'abc',
  },
  {
    chunks: ['axc\x1b[D\x1b[D', '\x1b[3~\r'],
    key: 'ac',
  },
  {
    chunks: ['ac\x1b[D', '\x1b[200~b\x1b[201~\r'],
    key: 'abc',
  },
])('terminal editing returns $key without echoing it', async ({ chunks, key }) => {
  const { input, output, written } = streams(true, true);
  const reading = readSecret(input, output, 'Key: ');
  for (const chunk of chunks) {
    input.write(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(await reading).toEqual({
    ok: true,
    value: key,
  });
  expect(written.join('')).toBe('Key: \n');
  expect(input.isRaw).toBe(true);
});

test('a later prompt on the same terminal cannot recall the previous secret', async () => {
  const { input, output } = streams(true);
  const first = readSecret(input, output, 'Key: ');
  input.write('sk-private\r');
  expect(await first).toEqual({
    ok: true,
    value: 'sk-private',
  });
  const second = readSecret(input, output, 'Key: ');
  input.write('\x1b[Areplacement\r');
  expect(await second).toEqual({
    ok: true,
    value: 'replacement',
  });
});

test('Ctrl-Z does not suspend the hidden prompt and expose subsequent typing to the shell', async () => {
  const before = process.listeners('SIGCONT');
  const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const { input, output, written } = streams(true);
    const reading = readSecret(input, output, 'Key: ');
    input.write('ab\x1ac\r');
    expect(await reading).toEqual({
      ok: true,
      value: 'abc',
    });
    expect(written.join('')).toBe('Key: \n');
    expect(signal).not.toHaveBeenCalled();
  } finally {
    signal.mockRestore();
    for (const listener of process.listeners('SIGCONT')) {
      if (!before.includes(listener)) process.off('SIGCONT', listener);
    }
  }
});

test('Backspace removes one character', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('abx\u007fc\n');
  expect(await reading).toEqual({
    ok: true,
    value: 'abc',
  });
});

test('Ctrl-C cancels', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('ab\u0003');
  expect(await reading).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('canceled') },
  });
  expect(input.isRaw).toBe(false);
});

test('piped input is read whole and loses only its line ending, including a Windows one', async () => {
  const { input, output, written } = streams(false);
  const reading = readSecret(input, output, 'Key: ');
  input.end('sk-abc\r\n');
  expect(await reading).toEqual({
    ok: true,
    value: 'sk-abc',
  });
  expect(written.join('')).toBe('');
});

test('an empty key is refused', async () => {
  const { input, output } = streams(false);
  const reading = readSecret(input, output, 'Key: ');
  input.end('\n');
  expect(await reading).toMatchObject({
    ok: false,
    error: { kind: 'invalid' },
  });
});

test('Ctrl-D on an empty line cancels, as end of input does at a terminal prompt', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('\u0004');
  expect(await reading).toMatchObject({
    ok: false,
    error: {
      kind: 'invalid',
      reason: 'canceled',
    },
  });
});

test('Ctrl-D at the end of a nonempty line leaves the key intact', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('ab\u0004c\r');
  expect(await reading).toEqual({
    ok: true,
    value: 'abc',
  });
});

test('a terminal that closes mid-prompt cancels instead of leaving the program waiting', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.end();
  expect(await reading).toMatchObject({
    ok: false,
    error: { reason: 'canceled' },
  });
});

test('a terminal read error cancels and keeps the error text', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.destroy(new Error('read EIO'));
  expect(await reading).toMatchObject({
    ok: false,
    error: {
      reason: 'canceled',
      message: expect.stringContaining('read EIO'),
    },
  });
  expect(input.isRaw).toBe(false);
});

test('Ctrl-C cancels with the same reason', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  input.write('\u0003');
  expect(await reading).toMatchObject({
    ok: false,
    error: { reason: 'canceled' },
  });
});

test('a terminal that hangs up while raw mode is restored cancels once, with no unhandled error', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const restored = deferred<void>();
  // restoring a hung-up terminal fails the way a real tty does: an error event, not a throw
  Object.assign(input, {
    setRawMode: (raw: boolean) => {
      if (!raw) setImmediate(() => {
        input.emit('error', new Error('setRawMode EIO'));
        restored.resolve();
      });
      return input;
    },
  });
  const reading = readSecret(input, new PassThrough(), 'Key: ');
  input.end();
  expect(await reading).toMatchObject({
    ok: false,
    error: { reason: 'canceled' },
  });
  await restored.promise;
});

test('a terminal that cannot enter raw mode cancels the prompt with the real error text', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {
      throw new Error('setRawMode EIO');
    },
  });
  expect(await readSecret(input, new PassThrough(), 'Key: ')).toMatchObject({
    ok: false,
    error: {
      reason: 'canceled',
      message: expect.stringContaining('setRawMode EIO'),
    },
  });
});

test('an error restoring the terminal after the prompt ended is written out, not dropped', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const restored = deferred<void>();
  Object.assign(input, {
    setRawMode: (raw: boolean) => {
      if (!raw) {
        setImmediate(() => {
          setImmediate(() => {
            input.emit('error', new Error('setRawMode EIO while restoring terminal'));
            restored.resolve();
          });
        });
      }
      return input;
    },
  });
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (chunk) => written.push(String(chunk)));
  const reading = readSecret(input, output, 'Key: ');
  input.end();
  await reading;
  await restored.promise;
  expect(written.join('')).toContain('setRawMode EIO while restoring terminal');
});

test('a key prompt whose text never reached the person is canceled, not answered', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => input,
  });
  const unseen = {
    write: () => true,
    delivered: async () => false,
  };
  const reading = readSecret(input, unseen, 'Key: ');
  input.write('sk-typed-blind\r');
  expect(await reading).toMatchObject({
    ok: false,
    error: { reason: 'canceled' },
  });
});

test('a terminal that closed while the prompt was being delivered cancels instead of waiting forever', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => input,
  });
  const output = {
    write: () => true,
    delivered: async () => {
      input.destroy();
      // the close event has fired before the prompt's own listeners exist
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    },
  };
  expect(await readSecret(input, output, 'Key: ')).toMatchObject({
    ok: false,
    error: { reason: 'canceled' },
  });
});

test('echo is switched off before the prompt is shown, so a fast paste is never displayed', async () => {
  const order: string[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (raw: boolean) => {
      order.push(`raw ${raw}`);
      return input;
    },
  });
  const output = { write: () => void order.push('prompt') };
  const reading = readSecret(input, output, 'Key: ');
  input.write('sk-pasted\r');
  await reading;
  expect(order.slice(0, 2)).toEqual(['raw true', 'prompt']);
});

test('a read error that arrives with a failed prompt delivery is the reason given', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => input,
  });
  const output = {
    write: () => true,
    delivered: async () => {
      input.destroy(new Error('terminal read EIO'));
      await new Promise((resolve) => setImmediate(resolve));
      return false;
    },
  };
  expect(await readSecret(input, output, 'Key: ')).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('terminal read EIO') },
  });
});

test('the terminal goes back to normal when the prompt could not be shown', async () => {
  const raw: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (on: boolean) => {
      raw.push(on);
      return input;
    },
  });
  await readSecret(input, {
    write: () => true,
    delivered: async () => false,
  }, 'Key: ');
  expect(raw).toEqual([true, false]);
});

test('an error restoring the terminal after a prompt that could not be shown is written out', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const restored = deferred<void>();
  Object.assign(input, {
    setRawMode: (raw: boolean) => {
      if (!raw) setImmediate(() => {
        input.emit('error', new Error('setRawMode EIO while restoring terminal'));
        restored.resolve();
      });
      return input;
    },
  });
  const written: string[] = [];
  const output = {
    write: (text: string) => void written.push(text),
    delivered: async () => false,
  };
  await readSecret(input, output, 'Key: ');
  await restored.promise;
  expect(written.join('')).toContain('setRawMode EIO while restoring terminal');
});

test('a terminal destroyed mid-prompt, with no end event, cancels instead of hanging', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  await new Promise((resolve) => setImmediate(resolve));
  input.destroy();
  expect(await reading).toMatchObject({
    ok: false,
    error: {
      kind: 'invalid',
      reason: 'canceled',
    },
  });
});

test('a terminal that ends mid-prompt without closing cancels instead of hanging', async () => {
  const { input, output } = streams(true);
  const reading = readSecret(input, output, 'Key: ');
  await new Promise((resolve) => setImmediate(resolve));
  input.emit('end');
  expect(await reading).toMatchObject({
    ok: false,
    error: {
      kind: 'invalid',
      reason: 'canceled',
    },
  });
});
