import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, TestRunner, vi } from 'vitest';
import { processRunning } from '../../../src/backend/processIdentity';
import { expected } from '../../../src/domain/errors';
import { LATE, settledWithin } from '../../../src/host/boundedWait';
import { startCli } from '../../host/cliProofStopKit';
import { type ProofHostHandoff, proofHostStart, runChild, startChild } from '../../processChild';
import { withProcessWorkLimitForTest } from '../../processChildLadder';
import { processDeadlines } from '../../setup/processDeadlines';
import { profile } from './program';

vi.setConfig(processDeadlines('testTimeout'));

async function identifyProbe(pid: number): Promise<ProofHostHandoff | undefined> {
  const start = await proofHostStart(pid, 'the child timeout probe');
  return start ? { pid, start } : undefined;
}

async function cleanProbe(probe?: ProofHostHandoff) {
  if (!probe || await proofHostStart(probe.pid, 'checking the child timeout probe') !== probe.start) return;
  try {
    process.kill(probe.pid, 'SIGKILL');
  } catch (error) {
    expected(error, 'ESRCH');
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
  let probe: ProofHostHandoff | undefined;
  try {
    const pc = profile(script, folder);
    const result = withProcessWorkLimitForTest(2_500, () =>
      kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, script, {}, '--approve').exited);
    const timedOut = expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    probe = await identifyProbe(pid);
    await timedOut;
    await vi.waitFor(() => expect(processRunning(pid)).toBe(false));
  } finally {
    await cleanProbe(probe);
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
  const parentScript = `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'inherit' }).unref();
  `;
  writeFileSync(parent, parentScript);
  writeFileSync(grandchild, `
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 100);
  `);
  let probe: ProofHostHandoff | undefined;
  try {
    const pc = profile(parent, folder);
    const result = withProcessWorkLimitForTest(2_500, () => kind === 'ordinary' ? pc.run(['--approve'])
      : kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, parent, {}, '--approve').exited);
    const timedOut = expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    probe = await identifyProbe(pid);
    await timedOut;
    // Pipe closure and the kernel publishing the descendant’s exit are separate events.
    await vi.waitFor(() => expect(processRunning(pid)).toBe(false));
  } finally {
    await cleanProbe(probe);
    rmSync(folder, { recursive: true, force: true });
  }
});

posix('deadline releases pipes still held by a detached descendant after its launcher exits', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(60_000);
  let workerPid = '';
  const detachedPipeScript = `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setInterval(() => {}, 100)'], { detached: true, stdio: 'inherit' },
    );
    require('node:fs').writeSync(1, String(worker.pid));
    worker.unref();
  `;
  const launcher = withProcessWorkLimitForTest(450, () => startChild({
    file: process.execPath, name: 'review pipe holder', args: ['-e', detachedPipeScript],
    onOutput: (stream, chunk) => { if (stream === 'stdout') workerPid += chunk; },
  }));
  const outcome = launcher.result.then(() => 'unexpected success', (error: Error) => error.message);
  let probe: ProofHostHandoff | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = new Promise<string>((resolve) => { watchdog = setTimeout(() => resolve('still pending'), 900); });
    await vi.waitFor(() => expect(workerPid.trim()).not.toBe(''));
    probe = await identifyProbe(Number(workerPid));
    expect(await Promise.race([outcome, pending])).toMatch(
      /(?:Unconfirmed shutdown for|Timed out waiting for) review pipe holder.*descendant may still hold the pipes/,
    );
    expect(launcher.exitCode).toBe(0);
    expect(launcher.pipesDestroyed).toBe(true);
    expect(processRunning(Number(workerPid))).toBe(true);
  } finally {
    clearTimeout(watchdog);
    await cleanProbe(probe);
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
  let probe: ProofHostHandoff | undefined;
  try {
    await Promise.race([ready, child.result]);
    if (child.pid) probe = await identifyProbe(child.pid);
    const error = await child.result.catch((cause: unknown) => cause);
    expect(processRunning(child.pid!), 'TERM-ignoring child survived the first stop').toBe(false);
    expect(error).toMatchObject({ message: expect.stringContaining('Timed out waiting for TERM-ignoring child') });
  } finally {
    await cleanProbe(probe);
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
  let probe: ProofHostHandoff | undefined;
  try {
    await Promise.race([ready, child.result]);
    if (child.pid) probe = await identifyProbe(child.pid);
    await child.stop('sigint', 'user interrupt', abort);
    await expect(child.result).rejects.toBe(abort);
    expect(processRunning(child.pid!)).toBe(false);
  } finally {
    await cleanProbe(probe);
  }
});

posix('managed cutoff releases the local pipes of an escaped descendant', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'owned-pipe-'));
  const pidFile = path.join(folder, 'pid');
  const escapedPipeScript = `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' },
    );
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
    worker.unref();
  `;
  const child = withProcessWorkLimitForTest(2_500, () => startChild({
    name: 'escaped pipe holder', file: process.execPath, args: ['-e', escapedPipeScript],
  }));
  const outcome = child.result.then(() => 'unexpected success', (error: Error) => error.message);
  const bounded = settledWithin(outcome, 3_500);
  let probe: ProofHostHandoff | undefined;
  try {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    probe = await identifyProbe(Number(readFileSync(pidFile, 'utf8')));
    const result = await bounded;
    expect(result, 'the child result is still pending after the cutoff').not.toBe(LATE);
    expect(result).toMatch(/escaped pipe holder.*descendant may still hold the pipes/);
    expect(processRunning(child.pid!)).toBe(false);
    expect(processRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(true);
  } finally {
    await cleanProbe(probe);
    rmSync(folder, { recursive: true, force: true });
  }
});
