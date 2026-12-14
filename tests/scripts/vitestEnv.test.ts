import { expect, it } from 'vitest';
import { withoutVitestEnv } from '../vitestEnv';

it('a nested Vitest run does not inherit the outer run VITEST settings', () => {
  const env = withoutVitestEnv({ VITEST_MAX_WORKERS: '2', VITEST_POOL_ID: '1', PUNCHLIST_OFFICE: 'required' });
  expect(env).toEqual({ PUNCHLIST_OFFICE: 'required' });
});
