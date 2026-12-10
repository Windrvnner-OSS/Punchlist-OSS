// Deadlines for tests that do real work, shared by every test folder.
// The folder flushes each write to disk. The Windows job measured 277 flushes or replacements of 100 ms to 1.9 s in
// one run (93 s in all, with one busy retry), so a test's time depends on how many writes it makes: real-disk tests
// there ran up to 22 s (under 3 s on Linux), and earlier runs went past the old 30 s. The deadline is about 2.7 times
// the slowest. Bridge and storage-writer tests that write real files use it too: one Windows run took 15 s or more
// for a test that takes 1.4 to 6 s in other runs, and another 8 s for one that takes under 1.2 s.
export const processTimeout = 60_000;

/** Keep a derived wait within its budget and never give a child process an unlimited zero timeout. */
export const wholeWaitMs = (milliseconds: number) => Math.max(1, Math.floor(milliseconds));

// Give named polls time on a slow disk and leave room for two sequential polls within a process test.
export const processWait = { timeout: wholeWaitMs(processTimeout * 5 / 12) };
// In-memory lifecycle polls leave room for two waits and their setup under the default test deadline.
export const inMemoryWait = { timeout: 1_500, interval: 10 };
