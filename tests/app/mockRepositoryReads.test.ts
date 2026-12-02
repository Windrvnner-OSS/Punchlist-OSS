import { expect, it, vi } from 'vitest';
import { mockAi, mockFirstPass, type Announcing } from '../../src/adapters/mocks';
import { fail } from '../../src/domain/result';
import { memRepo } from '../adapters/memRepo';

const message = 'The shared records are unavailable';
const refusal = fail({ kind: 'unreachable', message });
const opts = { latency: [0, 0] as [number, number] };

it.each(['finding', 'deal'] as const)('reports a refused %s list in a demo answer across deals', async (refused) => {
  const repo = memRepo();
  const list = repo.list.bind(repo);
  vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => kind === refused
    ? Promise.resolve(refusal) : list(kind, dealId));
  await expect(mockAi(opts, repo).answer({ message: 'What is open?', model: 'standard', history: [] }))
    .resolves.toMatchObject({ ok: false, error: { message } });
  await repo.close();
});

it('reports a failed folder read and leaves demo checklist counts unread', async () => {
  const repo = memRepo();
  vi.spyOn(repo, 'get').mockResolvedValue(refusal);
  await expect(mockAi(opts, repo).progress!('d1')).resolves.toMatchObject({ ok: false });
  await repo.close();
});

it.each(['finding', 'item', 'tombstone'] as const)('reports an unread demo checklist %s', async (refused) => {
  const repo = memRepo();
  await repo.transaction({
    writes: [{
      kind: 'finding', id: 'f_1', data: { id: 'f_1', dealId: 'd1', title: 'Check the ratio' }, expectedRev: null,
    }],
    index: { dealId: 'd1', add: [{ kind: 'finding', id: 'f_1' }] },
  });
  const list = repo.list.bind(repo);
  vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => kind === refused
    ? Promise.resolve(refusal) : list(kind, dealId));
  await expect(mockAi(opts, repo).checklist!('d1')).resolves.toMatchObject({ ok: false });
  await repo.close();
});

it('leaves the demo first pass incomplete after an unreadable item list', async () => {
  const repo: Announcing = Object.assign(memRepo(), { announce: vi.fn() });
  const list = repo.list.bind(repo);
  vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => kind === 'item'
    ? Promise.resolve(refusal) : list(kind, dealId));
  await expect(mockFirstPass(repo, 'unread-demo', 'Project Recovery', opts)).resolves.toMatchObject({ ok: false });
  await expect(mockAi(opts, repo).checked!('unread-demo')).resolves.toMatchObject({ ok: true, value: { at: null } });
  expect(await list('finding', 'unread-demo')).toEqual({ ok: true, value: [] });
});

it('does not record a demo check as complete when it cannot reread the finding it would mark', async () => {
  const repo = memRepo();
  const id = 'f_1';
  const dealId = 'demo-check-mark';
  await repo.transaction({
    writes: [{ kind: 'finding', id, data: { id, dealId, status: 'open' }, expectedRev: null }],
    index: { dealId, add: [{ kind: 'finding', id }] },
  });
  vi.spyOn(repo, 'get').mockResolvedValue(refusal);
  vi.stubGlobal('__check', { mark: 1 });
  try {
    const ai = mockAi(opts, repo);
    await expect(ai.checkAll!({ dealId })).resolves.toMatchObject({ ok: false });
    await expect(ai.checked!(dealId)).resolves.toMatchObject({ ok: true, value: { at: null } });
  } finally {
    vi.unstubAllGlobals();
    await repo.close();
  }
});
