import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, TestRunner, vi } from 'vitest';
import { processRunning } from '../../../src/backend/processIdentity';
import { expected } from '../../../src/domain/errors';
import { LATE, settledWithin } from '../../../src/host/boundedWait';
import { startCli } from '../../host/cliProofStopKit';
import { childClosed, childDeadline, childGroup, runChild, startChild } from '../../processChild';
import { withProcessWorkLimitForTest } from '../../processChildLadder';
import { processDeadlines } from '../../setup/processDeadlines';
import { profile } from './program';

vi.setConfig(processDeadlines('testTimeout'));

function signal(pid: number, value: NodeJS.Signals | 0) {
  try {
    process.kill(pid, value);
    return true;
  } catch (error) {
    expected(error, 'ESRCH');
    return false;
  }
}

test.each(['terminal', 'started CLI'])('%s timeout kills a child that ignores SIGTERM', async (kind) => {
  const task = TestRunner.getCurrentTest()!;
  expect(task.timeout).toBe(60_000);
  const folder = mkdtempSync(path.join(os.tmpdir(), 'proof-timeout-'));
  const script = path.join(folder, 'child.cjs');
  const pidFile = path.join(folder, 'pid');
  writeFileSync(script, `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 100);
  `);
  try {
    const pc = profile(script, folder);
    const result = withProcessWorkLimitForTest(2_500, () =>
      kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, script, {}, '--approve').exited);
    await expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(signal(pid, 0)).toBe(false));
  } finally {
    if (existsSync(pidFile)) {
      signal(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    }
    rmSync(folder, { recursive: true, force: true });
  }
});

const posix = test.skipIf(process.platform === 'win32');

posix.each(['ordinary', 'terminal', 'started CLI'])('%s timeout kills a descendant holding the pipes', async (kind) => {
  const task = TestRunner.getCurrentTest()!;
  expect(task.timeout).toBe(60_000);
  const folder = mkdtempSync(path.join(os.tmpdir(), 'proof-tree-timeout-'));
  const parent = path.join(folder, 'parent.cjs');
  const grandchild = path.join(folder, 'grandchild.cjs');
  const pidFile = path.join(folder, 'pid');
  writeFileSync(parent, `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'inherit' }).unref();
  `);
  writeFileSync(grandchild, `
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 100);
  `);
  try {
    const pc = profile(parent, folder);
    const result = withProcessWorkLimitForTest(2_500, () => kind === 'ordinary' ? pc.run(['--approve'])
      : kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, parent, {}, '--approve').exited);
    const timedOut = expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    await timedOut;
    expect(processRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  } finally {
    if (existsSync(pidFile)) signal(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    rmSync(folder, { recursive: true, force: true });
  }
});

posix('deadline releases pipes still held by a detached descendant after its launcher exits', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(60_000);
  const launcher = spawn(process.execPath, ['-e', `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setInterval(() => {}, 100)'], { detached: true, stdio: 'inherit' },
    );
    console.log(worker.pid);
    worker.unref();
  `], { ...childGroup, stdio: 'pipe' });
  let workerPid = '';
  launcher.stdout.on('data', (chunk) => { workerPid += chunk; });
  const closed = childClosed(launcher);
  const outcome = childDeadline(launcher, closed, 'review pipe holder', 450).then(
    () => 'unexpected success',
    (error: Error) => error.message,
  );
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await once(launcher, 'exit');
    const pending = new Promise<string>((resolve) => { watchdog = setTimeout(() => resolve('still pending'), 900); });
    expect(await Promise.race([outcome, pending])).toMatch(
      /Timed out waiting for review pipe holder.*descendant may still hold the pipes/,
    );
    expect(launcher.stdio.filter(Boolean).every((stream) => stream?.destroyed)).toBe(true);
    expect(signal(Number(workerPid), 0)).toBe(true);
  } finally {
    clearTimeout(watchdog);
    if (workerPid.trim()) signal(Number(workerPid), 'SIGKILL');
    for (const stream of launcher.stdio) stream?.destroy();
  }
});

posix('managed timeout sends hard stop to a TERM-ignoring child', async () => {
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const child = withProcessWorkLimitForTest(2_500, () => startChild({
    file: process.execPath,
    name: 'TERM-ignoring child',
    args: ['-e', `
      process.on('SIGTERM', () => {});
      require('node:fs').writeSync(1, 'ready');
      setInterval(() => {}, 1000);
    `],
    onOutput: (_stream, text) => { if (text.includes('ready')) markReady(); },
  }));
  try {
    await Promise.race([ready, child.result]);
    const error = await child.result.catch((cause: unknown) => cause);
    expect(processRunning(child.pid!), 'TERM-ignoring child survived the first stop').toBe(false);
    expect(error).toMatchObject({ message: expect.stringContaining('Timed out waiting for TERM-ignoring child') });
  } finally {
    if (child.pid && processRunning(child.pid)) signal(child.pid, 'SIGKILL');
  }
});

test('managed run captures tail bytes and preserves the nonzero status', async () => {
  const result = await runChild({
    name: 'tail output',
    file: process.execPath,
    args: ['-e', `
      const fs = require('node:fs');
      fs.writeSync(1, 'tail');
      fs.writeSync(2, 'detail');
      process.exitCode = 3;
    `],
  });
  expect(result).toEqual({ code: 3, signal: null, stdout: 'tail', stderr: 'detail' });
});

test('managed run reports the original startup error when no PID is assigned', async () => {
  await expect(runChild({ name: 'missing fixture', file: path.resolve('not-a-punchlist-test-executable') }))
    .rejects.toMatchObject({ cause: { code: 'ENOENT' } });
});

posix('managed interruption keeps the original abort after readiness', async () => {
  const abort = new Error('Abort proof command');
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const child = withProcessWorkLimitForTest(2_500, () => startChild({
    file: process.execPath,
    name: 'interrupted child',
    args: ['-e', `
      process.on('SIGINT', () => process.exit(7));
      require('node:fs').writeSync(1, 'ready');
      setInterval(() => {}, 1000);
    `],
    onOutput: (_stream, text) => { if (text.includes('ready')) markReady(); },
  }));
  try {
    await Promise.race([ready, child.result]);
    await child.stop('sigint', 'user interrupt', abort);
    await expect(child.result).rejects.toBe(abort);
    expect(processRunning(child.pid!)).toBe(false);
  } finally {
    if (child.pid && processRunning(child.pid)) signal(child.pid, 'SIGKILL');
  }
});

posix('managed cutoff releases the local pipes of an escaped descendant', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'owned-pipe-'));
  const pidFile = path.join(folder, 'pid');
  const launcher = `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' },
    );
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
    worker.unref();
  `;
  const child = withProcessWorkLimitForTest(2_500, () => startChild({
    name: 'escaped pipe holder', file: process.execPath, args: ['-e', launcher],
  }));
  const outcome = child.result.then(() => 'unexpected success', (error: Error) => error.message);
  try {
    const result = await settledWithin(outcome, 3_500);
    expect(result, 'the child result is still pending after the cutoff').not.toBe(LATE);
    expect(result).toMatch(/escaped pipe holder.*descendant may still hold the pipes/);
    expect(processRunning(child.pid!)).toBe(false);
    expect(processRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(true);
  } finally {
    if (existsSync(pidFile)) signal(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    rmSync(folder, { recursive: true, force: true });
  }
});
