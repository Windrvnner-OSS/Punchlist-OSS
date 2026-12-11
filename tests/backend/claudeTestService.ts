import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';

type ClaudeOptions = Parameters<typeof claudeService>[0];

export function claudeTestService(
  api: Pick<ClaudeOptions, 'fetch'> | undefined,
  overrides: Partial<ClaudeOptions> = {},
) {
  return claudeService({ key: 'test', models: claudeTiers, fetch: api?.fetch, maxRetries: 0, ...overrides });
}
