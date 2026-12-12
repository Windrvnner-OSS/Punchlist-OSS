import { clearTimeout, setTimeout } from 'node:timers';

// Deadlines for tests that do real work, shared by every test folder.
// The folder flushes each write to disk. The Windows job measured 277 flushes or replacements of 100 ms to 1.9 s in
// one run (93 s in all, with one busy retry), so a test's time depends on how many writes it makes: real-disk tests
// there ran up to 22 s (under 3 s on Linux), and earlier runs went past the old 30 s. The deadline is about 2.7 times
// the slowest. Bridge and storage-writer tests that write real files use it too: one Windows run took 15 s or more
// for a test that takes 1.4 to 6 s in other runs, and another 8 s for one that takes under 1.2 s.
export const processTimeout = 60_000;

// The Draft All proofs run dozens of CLI commands, each flushing the shared folder. On Windows CI the interrupted proof
// took 100.7 s in run 48972698764 and 119 s with the family records of #2098 (about 6% more folder reads and
// listings), against a 120 s deadline. Twice the slowest measured run leaves room for the next such records.
export const draftProofTimeout = 240_000;

/** Keep a derived wait within its budget and never give a child process an unlimited zero timeout. */
export const wholeWaitMs = (milliseconds: number) => Math.max(1, Math.floor(milliseconds));

// Give named polls time on a slow disk and leave room for two sequential polls within a process test.
export const processWait = { timeout: wholeWaitMs(processTimeout * 5 / 12) };
// In-memory lifecycle polls leave room for two waits and their setup under the default test deadline.
export const inMemoryWait = { timeout: 1_500, interval: 10 };

const diskDeadlineMultiplier = 2.7;
// In Windows CI run 48499722594, 2,500 successive saves with read-back took 141.5 seconds.
const successiveSaveMsPerWrite = 141_500 / 2_500;
// In Windows CI run 48504208023, 2,500 batch saves without read-back took 55.7 seconds.
const batchSaveMsPerWrite = 55_700 / 2_500;

// The same test ran in 5.6 s on some runs and took up to 141 s on others because Windows disk flush times vary.
// Scale the slowest measured run with the workload, using the process deadline as a floor.
export function flushedWritesTimeout(writes: number, mode: 'successive' | 'batch' = 'successive'): number {
  const msPerWrite = mode === 'batch' ? batchSaveMsPerWrite : successiveSaveMsPerWrite;
  return Math.max(processTimeout, Math.ceil(writes * msPerWrite * diskDeadlineMultiplier));
}

// A test whose own waits last up to processTimeout needs a deadline above them, so a stuck wait ends with its own
// message instead of the test's bare timeout.
export const waitedTestTimeout = processTimeout * 2;

// A wait that never ends fails with the name of the step that stalled, after half the process deadline by default.
// It uses wall-clock timers even in tests that advance the application's clock by hand.
export async function waitForStep<T>(pending: Promise<T>, step: string, timeout = processTimeout / 2): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${timeout} ms waiting for ${step}`)), timeout);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
