import { expect, it } from 'vitest';
import { fixtureEnv } from './vitestProjectFixture';

// The unit job caps its own workers with VITEST_MAX_WORKERS (#95); a nested fixture run keeps its own
// --maxWorkers 1, which that variable would override.
it('a fixture run does not inherit the CI worker cap', () => {
  const env = fixtureEnv({ VITEST_MAX_WORKERS: '2', PUNCHLIST_LIVE: '1' }, 'out/gate');
  expect(env.VITEST_MAX_WORKERS).toBeUndefined();
  expect(env.PUNCHLIST_GATE_DIR).toBe('out/gate');
  expect(env.PUNCHLIST_LIVE).toBe('');
});
