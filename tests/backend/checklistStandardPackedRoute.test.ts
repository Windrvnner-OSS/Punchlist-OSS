// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { narrowChecklistPlace } from '../../src/backend/checklistReadPolicy';
import { makeChecklistWork } from '../../src/backend/checklistSettlement';
import { permit, terms } from './checklistKnownLossKit';
import { nineSources } from './ownReadsKit';
import { doc } from './reviewKit';

it('uses one settleOwn invocation for narrow owners on both sides of a wide marker', async () => {
  const revision = { id: 'revision', text: 'Check the revised agreement' };
  const wide = { id: 'wide', text: 'Check every schedule' };
  const unassigned = { id: 'unassigned', text: 'Find the insurance certificate' };
  const agreement = doc(20, 'Agreement.pdf');
  const pair = [agreement, doc(21, 'Agreement Blackline.pdf')];
  const required = new Map([
    [terms.id, [agreement]], [revision.id, pair], [wide.id, nineSources],
  ]);
  type SettleOwn = Parameters<typeof makeChecklistWork>[0]['settleOwn'];
  const settleOwn = vi.fn<SettleOwn>(async () => []);
  const search = vi.fn(async () => {});
  const work = makeChecklistWork({
    narrow: narrowChecklistPlace(new Map()),
    width: 2,
    chooseChecklistEvidence: ({ id }, _look, _recorded, own, candidates) => {
      const selection = required.get(id);
      if (selection) own.set(id, selection);
      if (id === permit.id) candidates.set(id, [doc(22, 'Permit.pdf')]);
    },
    settleOwn, search, rejected: new Set(),
  });

  await work([terms, revision, wide, permit, unassigned]);

  const narrowIds = new Set([terms.id, revision.id, permit.id]);
  const calls = settleOwn.mock.calls.filter(([rows]) => rows.some(({ id }) => narrowIds.has(id)));
  expect(calls).toHaveLength(1);
  expect(calls.map(([rows]) => rows.map(({ id }) => id).filter((id) => narrowIds.has(id))))
    .toEqual([['terms', 'revision', 'permit']]);
  const [rows, selected, , policy] = calls[0];
  expect(rows).toEqual([terms, revision, wide, permit]);
  expect(selected.get(revision.id)).toEqual(pair);
  expect(policy.attempt).toMatchObject({ requireOwnSurvivor: true, onReplyLoss: 'withhold' });
  expect(search).toHaveBeenCalledExactlyOnceWith([unassigned]);
});
