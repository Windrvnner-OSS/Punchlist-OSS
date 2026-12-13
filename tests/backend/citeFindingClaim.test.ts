// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/domain/model';
import { citeFinding, raiseFinding } from '../../src/backend/reportsKit';
import { deal, setup, val } from './reviewKit';

const source = (page: number) => ({ doc: `doc_${String(page).padStart(24, '0')}`, docId: `doc_${String(page).padStart(24, '0')}`, loc: `p. ${page}`, quote: 'q' });

async function repoWithReportFinding() {
  const { repo } = setup(() => ({}), {});
  await deal(repo);
  const writes = { repo, clock: () => '2025-01-01T00:00:00Z' };
  const issue = { title: 'Relied on document missing', workstream: 'Legal', body: ['A relied-on document is not in the room.[^1]'],
    sources: [source(1)], report: 'doc_r' } as never;
  expect(await raiseFinding(writes, 'd1', 'f_1', issue)).toBe(true);
  return { repo, writes };
}
const stored = async (repo: Awaited<ReturnType<typeof repoWithReportFinding>>['repo']) =>
  val(await repo.get('finding', 'f_1'))!.envelope.data as Finding;

describe('citeFinding with an item that takes the finding', () => {
  it('writes the item and the added sources together', async () => {
    const { repo, writes } = await repoWithReportFinding();
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
    const data = await stored(repo);
    expect(data.itemId).toBe('i1');
    expect(data.sources.map((s) => s.loc)).toEqual(['p. 1', 'p. 2']);
  });

  it('refuses a finding another item already took, adding nothing', async () => {
    const { repo, writes } = await repoWithReportFinding();
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
    expect(await citeFinding(writes, 'f_1', [source(3)], { itemId: 'i2' })).toBe(false);
    const data = await stored(repo);
    expect(data.itemId).toBe('i1');
    expect(data.sources).toHaveLength(2);
  });

  it('accepts the same item again (two PCs)', async () => {
    const { writes } = await repoWithReportFinding();
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
  });
});
