import { expect } from 'vitest';
import type { Repository } from '../../src/ports';

export async function finding(
  repo: Repository, id: string, title: string, extra: object = {}, expectedRev: number | null = null,
) {
  const data = {
    id, dealId: 'd1', title, workstream: 'Legal', status: 'open', body: ['As written. [^1]'], sources: [], ...extra,
  };
  const saved = await repo.transaction({
    writes: [{ kind: 'finding', id, data, expectedRev }],
    index: { dealId: 'd1', add: [{ kind: 'finding', id }] },
  });
  expect(saved.ok).toBe(true);
}
