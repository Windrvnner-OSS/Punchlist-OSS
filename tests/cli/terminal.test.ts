// @vitest-environment node
import { startChild } from '../processChild';
import { processDeadlines } from '../setup/processDeadlines';
import { PassThrough, Writable } from 'node:stream';
import { expect, test, TestRunner, vi } from 'vitest';
import { finishRun, interruptHandler } from '../../src/cli/entry';
import { ownTerminal } from '../../src/cli/terminal';
import { processTimeout } from '../deadlines';

/** A stream whose every write fails the way a closed pipe or a full disk does. */
function failing(code: string, message: string) {
  return new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error(message), { code }));
    },
  });
}

function collecting() {
  const lines: string[] = [];
  const stream = new PassThrough().on('data', (chunk) => lines.push(String(chunk)));
  return { stream, lines };
}

test('a closed pipe on stdout is quiet and later writes are dropped', async () => {
  const terminal = ownTerminal({ stdout: failing('EPIPE', 'write EPIPE'), stderr: new PassThrough() });
  terminal.out.write('one\n');
  terminal.out.write('two\n');
  expect(await terminal.settle()).toEqual({ stream: 'stdout', closed: true });
});

test('any other write error on stdout is reported with its code and text', async () => {
  const terminal = ownTerminal({ stdout: failing('ENOSPC', 'no space left on device'), stderr: new PassThrough() });
  terminal.out.write('result\n');
  expect(await terminal.settle()).toEqual({ stream: 'stdout', closed: false, message: 'no space left on device' });
});

test('settle waits for a slow write to finish', async () => {
  const written: string[] = [];
  const slow = new Writable({
    write(chunk, _encoding, done) {
      setTimeout(() => {
        written.push(String(chunk));
        done();
      }, 20);
    },
  });
  const terminal = ownTerminal({ stdout: slow, stderr: new PassThrough() });
  terminal.out.write('late\n');
  await terminal.settle();
  expect(written).toEqual(['late\n']);
});

test('a write error on stdout ends the run as one failure line that says the command ran', async () => {
  const stderr = collecting();
  const terminal = ownTerminal({ stdout: failing('ENOSPC', 'no space left on device'), stderr: stderr.stream });
  const code = await finishRun(terminal, [], async () => {
    terminal.out.write('result\n');
    return 0;
  });
  expect(code).toBe(1);
  expect(stderr.lines.join('')).toContain('no space left on device');
  expect(stderr.lines.join('')).toContain('The command itself ran');
});

test('a closed pipe on stdout ends the run quietly with exit 0, as ripgrep and gh do', async () => {
  const stderr = collecting();
  const terminal = ownTerminal({ stdout: failing('EPIPE', 'write EPIPE'), stderr: stderr.stream });
  const code = await finishRun(terminal, [], async () => {
    terminal.out.write('help\n');
    return 3;
  });
  expect(code).toBe(0);
  expect(stderr.lines).toEqual([]);
});

test('an unexpected exception is one text error with the real message and its cause, never a stack', async () => {
  const stderr = collecting();
  const terminal = ownTerminal({ stdout: new PassThrough(), stderr: stderr.stream });
  const code = await finishRun(terminal, [], async () => {
    throw new Error('outer', { cause: new Error('inner reason') });
  });
  expect(code).toBe(1);
  const text = stderr.lines.join('');
  expect(text).toContain('outer: inner reason');
  expect(text).not.toContain('    at ');
});

test('an unexpected exception under --format json is the JSON envelope on stdout', async () => {
  const stdout = collecting();
  const terminal = ownTerminal({ stdout: stdout.stream, stderr: new PassThrough() });
  const code = await finishRun(terminal, ['deals', '--format', 'json'], async () => {
    throw new Error('boom', { cause: new Error('disk gone') });
  });
  expect(code).toBe(1);
  const body = JSON.parse(stdout.lines.join(''));
  expect(body).toMatchObject({ ok: false, error: { code: 'failed' } });
  expect(JSON.stringify(body)).toContain('boom: disk gone');
});

test('an interrupt says so first, closes the connection, then exits with 128 plus the signal', async () => {
  const stderr = collecting();
  const terminal = ownTerminal({ stdout: new PassThrough(), stderr: stderr.stream });
  const steps: string[] = [];
  const handle = interruptHandler({
    terminal,
    close: async () => void steps.push(`closed after ${stderr.lines.join('')}`),
    exit: (code) => void steps.push(`exit ${code}`),
  });
  await handle(2);
  expect(steps).toEqual(['closed after Interrupted.\n', 'exit 130']);
});

test('a reader leaving partway through a 2,000-row page loses nothing deliverable and raises no error', async () => {
  let accepted = 0;
  const leaving = new Writable({
    write(_chunk, _encoding, done) {
      accepted += 1;
      done(accepted > 1500 ? Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) : null);
    },
  });
  const terminal = ownTerminal({ stdout: leaving, stderr: new PassThrough() });
  for (let row = 1; row <= 2000; row += 1) terminal.out.write(`row ${row}\n`);
  expect(await terminal.settle()).toMatchObject({ closed: true });
  expect(accepted).toBeGreaterThanOrEqual(1500);
});

test('two settle calls waiting at once both finish', async () => {
  const slow = new Writable({ write: (_chunk, _encoding, done) => void setTimeout(done, 20) });
  const terminal = ownTerminal({ stdout: new PassThrough(), stderr: slow });
  terminal.err.write('Interrupted.\n');
  const both = await Promise.all([terminal.settle(), terminal.settle()]);
  expect(both).toEqual([undefined, undefined]);
});

test('an interrupt still exits when closing the connection fails', async () => {
  const terminal = ownTerminal({ stdout: new PassThrough(), stderr: new PassThrough() });
  const exits: number[] = [];
  const handle = interruptHandler({
    terminal, close: async () => Promise.reject(new Error('socket stuck')), exit: (code) => void exits.push(code),
  });
  await handle(15);
  expect(exits).toEqual([143]);
});

test('an interrupt exits even when both stdout and stderr readers stopped reading', async () => {
  const blocked = () => new Writable({ highWaterMark: 1, write: () => undefined });
  const terminal = ownTerminal({ stdout: blocked(), stderr: blocked() });
  terminal.out.write('a page the reader never takes\n');
  const exits: number[] = [];
  const handle = interruptHandler({ terminal, close: async () => undefined, exit: (code) => void exits.push(code) });
  await handle(15);
  expect(exits).toEqual([143]);
});

test('a real pipe whose reader leaves early ends quietly after megabytes of rows', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(processTimeout);
  const reader = startChild({
    name: 'the early pipe reader', file: process.execPath,
    args: ['-e', "process.stdin.once('data', () => process.exit(0))"],
    options: { stdio: ['pipe', 'ignore', 'ignore'] },
  });
  try {
    const terminal = ownTerminal({ stdout: reader.input!, stderr: new PassThrough() });
    const row = `${'question text '.repeat(70)}\n`;
    for (let at = 0; at < 3000; at += 1) {
      terminal.out.write(row);
      // give the reader's exit a chance to arrive between rows, as it would while a page is rendered
      if (at % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await terminal.settle()).toMatchObject({ stream: 'stdout', closed: true });
  } finally {
    await reader.stop('hard');
  }
}, processTimeout);

test('delivered tells whether everything written so far reached the reader', async () => {
  const open = ownTerminal({ stdout: new PassThrough(), stderr: new PassThrough() });
  open.err.write('Approve? ');
  expect(await open.err.delivered()).toBe(true);
  const closed = ownTerminal({ stdout: new PassThrough(), stderr: failing('EPIPE', 'write EPIPE') });
  closed.err.write('Approve? ');
  expect(await closed.err.delivered()).toBe(false);
});

test('an interrupt says when the connection would not close, and still exits', async () => {
  const stderr = collecting();
  const terminal = ownTerminal({ stdout: new PassThrough(), stderr: stderr.stream });
  const exits: number[] = [];
  const handle = interruptHandler({
    terminal, close: async () => Promise.reject(new Error('socket close EIO')), exit: (code) => void exits.push(code),
  });
  await handle(15);
  expect(exits).toEqual([143]);
  expect(stderr.lines.join('')).toContain('socket close EIO');
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

test('an emitted null error is a write failure, not a TypeError or a successful callback', async () => {
  const stdout = new PassThrough();
  const terminal = ownTerminal({ stdout, stderr: new PassThrough() });
  stdout.emit('error', null);
  expect(await terminal.settle()).toEqual({ stream: 'stdout', closed: false, message: 'null' });
});
