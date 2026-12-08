/**
 * `vi.waitFor` gives up after one second unless told otherwise, and work on a slow disk can pass that. Backend tests
 * wait on real-disk work (indexing, shared logs), so their waits last as long as the host tests' deadline
 * (`processTimeout` in tests/host/hostLifecycleHarness.ts, #2024). A test whose waits can last that long needs its
 * own deadline above it (`waitedTestTimeout`), so a stuck wait ends with its own message.
 */
export const realDiskWait = { timeout: 60_000 };
export const waitedTestTimeout = realDiskWait.timeout * 2;
