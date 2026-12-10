// Deadlines for tests that do real work, shared by every test folder.
// The folder flushes each write to disk. The Windows job measured 277 flushes or replacements of 100 ms to 1.9 s in
// one run (93 s in all, with one busy retry), so a test's time depends on how many writes it makes: real-disk tests
// there ran up to 22 s (under 3 s on Linux), and earlier runs went past the old 30 s. The deadline is about 2.7 times
// the slowest. Bridge and storage-writer tests that write real files use it too: one Windows run took 15 s or more
// for a test that takes 1.4 to 6 s in other runs, and another 8 s for one that takes under 1.2 s.
export const processTimeout = 60_000;

const diskDeadlineMultiplier = 2.7;
// In Windows CI, 2,500 successive saves with read-back took up to 141 seconds.
const successiveSaveMsPerWrite = 141_000 / 2_500;
// In Windows CI, 2,500 batch saves without read-back took 36 seconds.
const batchSaveMsPerWrite = 36_000 / 2_500;

// Scale the measured Windows cost with the workload, keeping the usual process deadline as a floor.
export function flushedWritesTimeout(writes: number, mode: 'successive' | 'batch' = 'successive'): number {
  const msPerWrite = mode === 'batch' ? batchSaveMsPerWrite : successiveSaveMsPerWrite;
  return Math.max(processTimeout, Math.ceil(writes * msPerWrite * diskDeadlineMultiplier));
}

// A test whose own waits last up to processTimeout needs a deadline above them, so a stuck wait ends with its own
// message instead of the test's bare timeout.
export const waitedTestTimeout = processTimeout * 2;
