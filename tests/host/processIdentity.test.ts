// @vitest-environment node
// A process's start time tells a pid's current owner from an earlier process that had the same pid.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { processStartTime } from '../../src/host/processIdentity';

it('gives this process the same start time every time', () => {
  const first = processStartTime(process.pid);
  expect(first).toMatch(/\S/);
  expect(processStartTime(process.pid)).toBe(first);
});

it('tells two different processes apart', async () => {
  const child = spawn('node', ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    expect(processStartTime(child.pid as number)).toMatch(/\S/);
    expect(processStartTime(child.pid as number)).not.toBe(processStartTime(process.pid));
  } finally {
    child.kill('SIGKILL');
  }
});

it('has no start time for a pid that does not exist', () => {
  expect(processStartTime(2 ** 22 + 54321)).toBeNull();
});
