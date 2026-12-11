// @vitest-environment node
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { onTestFinished, expect, test, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { forwardOwnedSpawn, reapAtTestEnd, signalOwnedChild } from '../processChild';
import { processDeadlines } from '../setup/processDeadlines';
import { currentProcessEntry } from '../setup/processLaunchContext';

vi.setConfig(processDeadlines('testTimeout'));

test('a production launch spy leaves the child alive until the body ends, then reaps it before the ceiling', () => {
  const ceiling = currentProcessEntry()!.outerBy;
  const spy = vi.spyOn(childProcess, 'spawn');
  const launch = () => forwardOwnedSpawn(
    process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }, 'close',
    (child) => { reapAtTestEnd(child, 'the production launch spy child'); },
  );
  let child: ReturnType<typeof launch> | undefined;
  // Vitest runs finish callbacks in reverse registration order, so this observes the completed reaper.
  onTestFinished(() => {
    spy.mockRestore();
    if (!child) throw new Error('The production spy did not launch a child');
    try {
      expect(child.signalCode ?? child.exitCode, 'the reaper confirmed exit').not.toBeNull();
      expect(performance.now()).toBeLessThan(ceiling);
    } finally {
      if (child.signalCode === null && child.exitCode === null) signalOwnedChild(child, 'SIGKILL');
    }
  });
  spy.mockImplementation(() => {
    child = launch();
    return child;
  });
  const observed = childProcess.spawn(process.execPath);
  expect(observed.pid).toBeGreaterThan(0);
  expect(observed.signalCode ?? observed.exitCode).toBeNull();
}, processTimeout);

test('a launcher-only reaper confirms exit when inherited handles cannot close', () => {
  const launcher = Object.assign(new EventEmitter(), {
    connected: false,
    pid: 123,
    stdout: null,
    stderr: null,
    stdio: [],
    unref: vi.fn(),
    kill: vi.fn(() => {
      launcher.emit('exit', null, 'SIGKILL');
      return true;
    }),
  });
  onTestFinished(() => {
    expect(launcher.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(launcher.unref).toHaveBeenCalledOnce();
  });
  // The escaped host owns its inherited handles. This reaper owns only the observed launcher.
  reapAtTestEnd(launcher as unknown as childProcess.ChildProcess, 'the launcher with inherited handles', 'exit');
}, processTimeout);
