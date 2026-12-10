import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, TestRunner, vi } from 'vitest';
import { processRunning } from '../../../src/backend/processIdentity';
import { expected } from '../../../src/domain/errors';
import { startCli } from '../../host/cliProofStopKit';
import { profile } from './program';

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
  const folder = mkdtempSync(path.join(os.tmpdir(), 'proof-timeout-'));
  const script = path.join(folder, 'child.cjs');
  const pidFile = path.join(folder, 'pid');
  writeFileSync(script, `
    process.on('SIGTERM', () => {});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 100);
  `);
  const task = TestRunner.getCurrentTest()!;
  const clock = vi.spyOn(TestRunner, 'getCurrentTest').mockReturnValue({ ...task, timeout: 2_500 });
  try {
    const pc = profile(script, folder);
    const result = kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, script, {}, '--approve').exited;
    await expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(signal(pid, 0)).toBe(false));
  } finally {
    clock.mockRestore();
    if (existsSync(pidFile)) {
      signal(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    }
    rmSync(folder, { recursive: true, force: true });
  }
});

const posix = test.skipIf(process.platform === 'win32');

posix.each(['ordinary', 'terminal', 'started CLI'])('%s timeout kills a descendant holding the pipes', async (kind) => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'proof-tree-timeout-'));
  const parent = path.join(folder, 'parent.cjs');
  const grandchild = path.join(folder, 'grandchild.cjs');
  const pidFile = path.join(folder, 'pid');
  writeFileSync(parent, `
    require('node:child_process').spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'inherit' }).unref();
  `);
  writeFileSync(grandchild, `
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 100);
  `);
  const task = TestRunner.getCurrentTest()!;
  const clock = vi.spyOn(TestRunner, 'getCurrentTest').mockReturnValue({ ...task, timeout: 2_500 });
  try {
    const pc = profile(parent, folder);
    const result = kind === 'ordinary' ? pc.run(['--approve'])
      : kind === 'terminal' ? pc.terminal([], '--approve') : startCli(pc, parent, {}, '--approve').exited;
    const timedOut = expect(result).rejects.toThrow(/Timed out waiting for the .* command --approve to exit/);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    await timedOut;
    expect(processRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  } finally {
    clock.mockRestore();
    if (existsSync(pidFile)) signal(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    rmSync(folder, { recursive: true, force: true });
  }
});
