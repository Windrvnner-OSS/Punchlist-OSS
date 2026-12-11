// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ELSEWHERE } from '../adapters/memRepo';
import { processTimeout } from '../deadlines';
import { scaleMemoInput } from '../fixtures/memoScale';
import { ask, deal, FA, searchFor, setup, val, type Call } from './aiKit';

vi.setConfig({ testTimeout: processTimeout });

it('searches synced cited prose and preserves an unrecognized paragraph among 501 findings', async () => {
  const turn = (_call: Call, n: number) => n === 1
    ? searchFor('Lock-up ratio', 'findings') : { text: 'Done.', sources: [] };
  const s = setup(turn, { d1: [] }, { turn });
  await deal(s.repo);
  const rows = Array.from({ length: 500 }, (_, index) => {
    const { title } = scaleMemoInput.findings[index % scaleMemoInput.findings.length];
    const id = `f_scale_${index}`;
    return { id, title, dealId: 'd1', status: 'open', workstream: 'Legal', body: ['Terms reviewed.'], sources: [] };
  });
  val(await s.repo.transaction({
    writes: rows.map((data) => ({ kind: 'finding', id: data.id, data, expectedRev: null })),
    index: { dealId: 'd1', add: rows.map(({ id }) => ({ kind: 'finding', id })) },
  }));
  const unrecognized = { note: 'The notice period is still under review.' };
  const body = [['The lock-up ratio review is pending.', { cite: 1, before: ' ' }], unrecognized];
  s.repo.peer.create('finding', 'f_synced', {
    id: 'f_synced', dealId: 'd1', title: 'Lock-up ratio at signing',
    status: 'open', workstream: 'Legal', body, sources: [{ docId: FA.docId, doc: FA.name, loc: 'p. 2' }],
  }, 'd1', ELSEWHERE);
  val(await s.repo.sync());
  expect(val(await s.repo.get('finding', 'f_synced'))?.envelope.data).toMatchObject({ body });
  val(await s.ai.answer(ask('What is the lock-up ratio at signing?')));
  expect(s.turns[1].prompt).toContain('The lock-up ratio review is pending.');
  expect(s.turns[1].prompt).not.toContain('[^1]');
  expect(s.turns[1].prompt).toContain(JSON.stringify(unrecognized));
  const saved = val(await s.repo.get('finding', 'f_synced'));
  expect(saved?.envelope.data).toMatchObject({ body });
});
