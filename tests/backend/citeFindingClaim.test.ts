// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/domain/model';
import { takeCoveringFinding } from '../../src/backend/findingCoverage';
import { citeFinding, raiseFinding } from '../../src/backend/reportsKit';
import { deal, setup, val } from './reviewKit';

const docOf = (page: number) => `doc_${String(page).padStart(24, '0')}`;
const source = (page: number) => ({ doc: docOf(page), docId: docOf(page), loc: `p. ${page}`, quote: 'q' });

async function repoWithReportFinding() {
  const { repo } = setup(() => ({}), {});
  await deal(repo);
  const writes = { repo, clock: () => '2025-01-01T00:00:00Z' };
  const issue = { title: 'Relied on document missing', workstream: 'Legal',
    body: ['A relied-on document is not in the room.[^1]'],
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

  it('adds the sources of a second item and leaves the finding with the first', async () => {
    const { repo, writes } = await repoWithReportFinding();
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
    expect(await citeFinding(writes, 'f_1', [source(3)], { itemId: 'i2' })).toBe(true);
    const data = await stored(repo);
    expect(data.itemId).toBe('i1');
    expect(data.sources).toHaveLength(3);
  });

  it('refuses a finding closed since it was offered, so the item raises its own', async () => {
    const { repo, writes } = await repoWithReportFinding();
    const row = val(await repo.get('finding', 'f_1'))!;
    val(await repo.transaction({
      writes: [{ kind: 'finding', id: 'f_1', expectedRev: row.rev,
        data: { ...(row.envelope.data as object), status: 'closed' } }],
    }));
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(false);
    expect((await stored(repo)).itemId).toBeUndefined();
  });

  it('accepts the same item again (two PCs)', async () => {
    const { writes } = await repoWithReportFinding();
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
    expect(await citeFinding(writes, 'f_1', [source(2)], { itemId: 'i1' })).toBe(true);
  });
});

describe('takeCoveringFinding when the take cannot be made', () => {
  const body = { title: 'Missing', body: ['Words. [^1]'], sources: [source(2)] };
  type Extra = { writes: never; keep?: (e: unknown) => unknown; unreachable?: (e: unknown) => boolean };
  const base = (askSort: (...a: never[]) => Promise<unknown[]>, extra: Extra) => ({
    fast: 'm', budget: 1_000_000, limit: 2_000_000, workstreams: ['Legal'], askSort: askSort as never,
    keep: () => {}, unreachable: () => false, ...extra,
  });
  const rows = async (repo: Awaited<ReturnType<typeof repoWithReportFinding>>['repo']) =>
    val(await repo.list('finding', 'd1'));

  it('keeps a failed reply and takes nothing, so the item raises its own', async () => {
    const { repo, writes } = await repoWithReportFinding();
    const kept: unknown[] = [];
    const keep = (e: unknown) => kept.push(e);
    const d = base(async () => { throw new Error('model said no'); }, { writes: writes as never, keep });
    expect(await takeCoveringFinding(d, await rows(repo), [], 'i1', body)).toBeUndefined();
    expect(String(kept[0])).toContain('model said no');
    expect((await stored(repo)).itemId).toBeUndefined();
  });

  it('lets an unreachable service stop the check', async () => {
    const { repo, writes } = await repoWithReportFinding();
    const down = Object.assign(new Error('unreachable'), { code: 'unreachable' });
    const d = base(async () => { throw down; }, { writes: writes as never, unreachable: (e: unknown) => e === down });
    await expect(takeCoveringFinding(d, await rows(repo), [], 'i1', body)).rejects.toBe(down);
  });

  it('takes a finding another item took while the model was asked, which stays with that item', async () => {
    const { repo, writes } = await repoWithReportFinding();
    const d = base(async () => {
      expect(await citeFinding(writes, 'f_1', [], { itemId: 'i9' })).toBe(true);
      return [{ p: 1, workstream: 'Legal', same: 'f_1' }];
    }, { writes: writes as never });
    expect(await takeCoveringFinding(d, await rows(repo), [], 'i1', body)).toBe('f_1');
    expect((await stored(repo)).itemId).toBe('i9');
  });

  it('takes nothing when the finding was deleted while the model was asked', async () => {
    const { repo, writes } = await repoWithReportFinding();
    const d = base(async () => {
      const row = val(await repo.get('finding', 'f_1'))!;
      val(await repo.transaction({ writes: [], deletes: [{ kind: 'finding', id: 'f_1', expectedRev: row.rev }] }));
      return [{ p: 1, workstream: 'Legal', same: 'f_1' }];
    }, { writes: writes as never });
    expect(await takeCoveringFinding(d, await rows(repo), [], 'i1', body)).toBeUndefined();
  });
});
