import { expect, it, vi } from 'vitest';
import { citeFinding } from '../../src/backend/reportsKit';
import { memRepo } from '../adapters/memRepo';

it('leaves report citations owed when their finding cannot be read', async () => {
  const clock = () => '2026-11-09T16:00:00.000Z';
  const repo = memRepo(clock);
  vi.spyOn(repo, 'get').mockRejectedValue(new Error('Repository unavailable'));
  await expect(citeFinding({ repo, clock }, 'finding', [])).resolves.toBe(false);
});
