// @vitest-environment node
// Ending a process the launcher did not fork, as the next launcher ends a host whose start never finished.
import { processDeadlines } from '../setup/processDeadlines';
import { forwardOwnedSpawn, signalOwnedChild } from '../processChild';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { processRunning } from '../../src/backend/processIdentity';
import { endProcess } from '../../src/host/endProcess';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const alive = processRunning;
const endFixture = (child: ChildProcess, wait: number) => endProcess(child.pid!, wait, undefined, (_pid, signal) =>
  signalOwnedChild(child, signal));

it('ends a process that answers SIGTERM, without waiting out the bound', async () => {
  const child = forwardOwnedSpawn('node', ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  const began = Date.now();
  await endFixture(child, 20_000);
  await exited;
  expect(Date.now() - began).toBeLessThan(10_000);
}, processTimeout);

// Windows ends the process at SIGTERM without running a handler (Node docs), so there it ends at once.
it('kills a process that ignores SIGTERM once the bound passes', async () => {
  const script = "process.on('SIGTERM', () => {}); process.on('disconnect', () => {}); process.send('ready');";
  const child = forwardOwnedSpawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit');
  const [ready] = await once(child, 'message');
  expect(ready).toBe('ready');
  const pid = child.pid!;
  expect(alive(pid)).toBe(true);
  await endFixture(child, 1_000);
  const [code, signal] = await exited;
  if (process.platform === 'win32') expect(code ?? signal).not.toBeNull();
  else expect([code, signal]).toEqual([null, 'SIGKILL']);
  expect(alive(pid)).toBe(false);
}, processTimeout);

it('returns at once for a process that is already gone', async () => {
  await expect(endProcess(2 ** 22 + 12345, 1_000, undefined, () => {
    throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
  })).resolves.toBeUndefined();
});

it('reports a process it may not signal instead of treating it as gone', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  });
  try {
    await expect(endProcess(4242, 100)).rejects.toThrow('operation not permitted');
  } finally {
    kill.mockRestore();
  }
});

it('reports a process that is still running after SIGKILL', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true); // every signal "works", the process stays
  try {
    await expect(endProcess(4243, 100)).rejects.toThrow(/still running after SIGKILL/);
  } finally {
    kill.mockRestore();
  }
});

it('reports a SIGKILL it may not send', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 'SIGKILL') throw Object.assign(new Error('kill not permitted'), { code: 'EPERM' });
    return true;
  });
  try {
    await expect(endProcess(4244, 100)).rejects.toThrow('kill not permitted');
  } finally {
    kill.mockRestore();
  }
});

it('sends nothing when the pid is already not the process it was asked to end', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  try {
    await endProcess(4246, 100, () => false);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

it('does not send SIGKILL once the pid is no longer the process it was asked to end', async () => {
  const sent: unknown[] = [];
  const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    sent.push(signal);
    return true;
  });
  try {
    await endProcess(4245, 100, () => false);
    expect(sent).not.toContain('SIGKILL');
  } finally {
    kill.mockRestore();
  }
});
