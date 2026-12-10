import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import type { fakeApi } from './claudeStandIn';

export function claudeTestService(
  api: ReturnType<typeof fakeApi>,
  overrides: Partial<Parameters<typeof claudeService>[0]> = {},
) {
  return claudeService({ key: 'test', models: claudeTiers, fetch: api.fetch, maxRetries: 0, ...overrides });
}
