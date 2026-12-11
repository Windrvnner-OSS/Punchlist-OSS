// @vitest-environment node
// A process's start time tells a pid's current owner from an earlier process that had the same pid.
import { runSyncOutput, startChild, stopLifecycleHost } from '../processChild';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { holdsProcess, parseProcStat, processRunning, processStartTime } from '../../src/backend/processIdentity';
import * as identity from '../../src/backend/processIdentity';
import { makeZombie } from '../backend/zombieProcess';

const readStart = (pid: number) => processStartTime(pid, {
  run: (file, args, { timeout }) => runSyncOutput(file, args, {
    timeout, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }),
});

it('stops a detached Linux host that exits during the identity read', async () => {
  if (process.platform !== 'linux') return;
  const gone = Object.assign(new Error('ESRCH: no such process, read'), { code: 'ESRCH', syscall: 'read' });
  const stat = vi.spyOn(identity, 'linuxStat').mockReturnValue(null).mockImplementationOnce(() => {
    throw gone;
  });
  try {
    await expect(stopLifecycleHost({ pid: 2 ** 22 + 54321, start: '1' }, 'detached host')).resolves.toBeUndefined();
  } finally {
    stat.mockRestore();
  }
}, processTimeout);

it('keeps the original read failure when a detached Linux host cannot be identified', async () => {
  if (process.platform !== 'linux') return;
  const denied = Object.assign(new Error('EACCES: permission denied, read'), { code: 'EACCES', syscall: 'read' });
  const stat = vi.spyOn(identity, 'linuxStat').mockReturnValue(null).mockImplementationOnce(() => {
    throw denied;
  });
  try {
    const stop = stopLifecycleHost({ pid: 2 ** 22 + 54321, start: '1' }, 'detached host');
    await expect(stop).rejects.toHaveProperty('cause', denied);
  } finally {
    stat.mockRestore();
  }
}, processTimeout);

it('gives this process the same start time every time', () => {
  const first = readStart(process.pid);
  expect(first).toMatch(/\S/);
  expect(readStart(process.pid)).toBe(first);
}, processTimeout);

it('tells two different processes apart', async () => {
  const child = startChild({
    name: 'the process identity fixture', file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    options: { stdio: 'ignore' },
  });
  try {
    expect(readStart(child.pid as number)).toMatch(/\S/);
    expect(readStart(child.pid as number)).not.toBe(readStart(process.pid));
  } finally {
    await child.stop('hard');
  }
}, processTimeout);

it('has no start time for a pid that does not exist', () => {
  expect(readStart(2 ** 22 + 54321)).toBeNull();
}, processTimeout);

it('reads the start time and state from a stat line whose command name holds parentheses', () => {
  const fields = Array.from({ length: 30 }, (_, index) => String(index));
  const line = `123 (odd) name) Z ${fields.slice(1).join(' ')}`;
  const stat = parseProcStat(line);
  expect(stat.state).toBe('Z');
  expect(stat.start).toBe(fields[19]);
});

const failing = (status: number | null, stderr = '') => () => {
  throw Object.assign(new Error('the tool failed'), { status, stderr });
};

it('reads a missing process from ps as its plain exit status 1 with nothing on stderr', () => {
  expect(processStartTime(7, { platform: 'darwin', run: failing(1) })).toBeNull();
});

it('does not read any other ps failure as a missing process', () => {
  expect(() => processStartTime(7, { platform: 'darwin', run: failing(1, 'ps: not permitted') })).toThrow('failed');
  expect(() => processStartTime(7, { platform: 'darwin', run: failing(2) })).toThrow('failed');
  expect(() => processStartTime(7, { platform: 'darwin', run: failing(null) })).toThrow('failed');
});

it('reads a missing Windows process as no output and any failure of PowerShell as a failure', () => {
  const asked: string[][] = [];
  const quiet = (_file: string, args: string[]) => { asked.push(args); return '\r\n'; };
  expect(processStartTime(7, { platform: 'win32', run: quiet })).toBeNull();
  expect(asked[0]?.join(' ')).toContain('NoProcessFoundForGivenId');
  expect(() => processStartTime(7, { platform: 'win32', run: failing(1, 'Access is denied') })).toThrow('failed');
  expect(processStartTime(7, { platform: 'win32', run: () => '133800000000000000\r\n' })).toBe('133800000000000000');
});

it('counts a zombie, or a pid now owned by another process, as no longer that process', () => {
  const seams = (start: string | null, zombie: boolean) => ({ startOf: () => start, zombie: () => zombie });
  expect(holdsProcess(7, 'a', seams('a', false))).toBe(true);
  expect(holdsProcess(7, 'a', seams('a', true))).toBe(false);
  expect(holdsProcess(7, 'a', seams('b', false))).toBe(false);
  expect(holdsProcess(7, 'a', seams(null, false))).toBe(false);
});

it('counts a live process as running and a pid nothing has as not running', () => {
  expect(processRunning(process.pid)).toBe(true);
  expect(processRunning(2 ** 22 + 54321)).toBe(false);
});

it('counts an ended process not yet collected as not running', async () => {
  // Only Linux keeps an ended process visible until its parent collects it, and a skipped test needs an allowance
  if (process.platform !== 'linux') return;
  const zombie = await makeZombie();
  expect(processRunning(zombie.pid)).toBe(false);
  await zombie.reap();
  expect(processRunning(zombie.pid)).toBe(false);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
