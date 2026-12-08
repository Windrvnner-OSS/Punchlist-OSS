// A test file's first step: make `vi.waitFor` wait as long as the real-disk deadline by default.
// Its own default is one second, which work on a slow disk can pass (the same wait class as tests/host, #2024).
import { vi } from 'vitest';

/** The same deadline the host tests give their waits (`processTimeout` in tests/host/hostLifecycleHarness.ts). */
const REAL_DISK_WAIT_MS = 60_000;
const waitFor = vi.waitFor.bind(vi);

vi.waitFor = ((callback, options) => waitFor(callback, options ?? { timeout: REAL_DISK_WAIT_MS })) as typeof vi.waitFor;
