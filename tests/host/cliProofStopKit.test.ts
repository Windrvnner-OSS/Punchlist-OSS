import { expect, test, vi } from 'vitest';
import { killTree } from '../../src/backend/officeProcess';
import { processWait } from '../deadlines';
import { killCli, type startCli } from './cliProofStopKit';

vi.mock('../../src/backend/officeProcess', () => ({ killTree: vi.fn() }));

type Started = ReturnType<typeof startCli>;

test.each([
  ['the CLI proof command to be interrupted', new Promise<null>(() => {}), true],
  ['the interrupted CLI proof command to exit', Promise.resolve(null), false],
] as const)('reports a stalled wait for %s', async (wait, killed, alreadyExited) => {
  vi.useFakeTimers();
  try {
    vi.mocked(killTree).mockReturnValue(killed);
    const exited: Started['exited'] = alreadyExited
      ? Promise.resolve({ code: 0, signal: null, out: '' })
      : new Promise(() => {});
    const outcome = killCli({ child: { pid: 123 }, exited }).then(
      () => 'unexpected success',
      (error: Error) => error.message,
    );
    const watchdog = new Promise<string>((resolve) => {
      setTimeout(() => resolve('still pending'), processWait.timeout + 150);
    });
    await vi.advanceTimersByTimeAsync(processWait.timeout + 150);
    expect(await Promise.race([outcome, watchdog])).toBe(`Timed out waiting for ${wait}`);
  } finally {
    vi.useRealTimers();
  }
});
