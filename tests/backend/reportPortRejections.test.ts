import { expect, it, vi } from 'vitest';
import { citeFinding } from '../../src/backend/reportsKit';
import { resultValue } from '../../src/domain/result';
import { memRepo } from '../adapters/memRepo';

it('leaves report citations owed when their finding cannot be read', async () => {
  const clock = () => '2026-11-09T16:00:00.000Z';
  const repo = memRepo(clock);
  const id = 'finding';
  const original = { doc: 'Credit agreement.pdf', docId: 'doc_credit', loc: 'p. 3' };
  const owed = { doc: 'Advisor report.pdf', docId: 'doc_report', loc: 'p. 9' };
  const data = { id, dealId: 'd1', title: 'Funding condition open', sources: [original], report: 'doc_report' };
  resultValue(await repo.transaction({ writes: [{ kind: 'finding', id, data, expectedRev: null }] }));
  const before = resultValue(await repo.get('finding', id));
  const read = repo.get.bind(repo);
  const refused = vi.spyOn(repo, 'get').mockImplementation(async (kind, recordId) => {
    if (kind === 'finding' && recordId === id) throw new Error('Repository unavailable');
    return read(kind, recordId);
  });
  const writes = vi.spyOn(repo, 'transaction');
  try {
    await expect(citeFinding({ repo, clock }, id, [owed])).resolves.toBe(false);
    expect(refused.mock.calls).toEqual([['finding', id]]);
    expect(writes).not.toHaveBeenCalled();
    expect(resultValue(await read('finding', id))).toEqual(before);
  } finally {
    refused.mockRestore();
  }
  await expect(citeFinding({ repo, clock }, id, [owed])).resolves.toBe(true);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(resultValue(await read('finding', id))).toMatchObject({
    rev: 2, envelope: { data: { ...data, sources: [original, owed], updatedAt: clock() } },
  });
});
