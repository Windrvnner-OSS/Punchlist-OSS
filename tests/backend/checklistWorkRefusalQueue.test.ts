// @vitest-environment node
import { expect, it } from 'vitest';
import { requiredChecklistRead } from '../../src/backend/checklistReadPolicy';
import { checklistRun } from '../../src/backend/checklistRunState';
import { makeChecklistWork } from '../../src/backend/checklistSettlement';
import { doc } from './reviewKit';

const item = { id: 'agreement', text: 'Confirm the signed agreement' };
const fallback = { id: 'permit', text: 'Confirm the issued permit' };
const peer = { id: 'schedule', text: 'Confirm the signed schedule' };
const source = doc(1, 'Agreement.pdf');

it.each([false, true])('stops the search on refusal only when recovery is queued (%s)', async (queued) => {
  const searched: string[] = [];
  const refusal = new Error('Model refused the checklist call');
  const work = makeChecklistWork({
    narrow: requiredChecklistRead,
    width: 3,
    eligible: () => true,
    rejected: new Set(),
    chooseChecklistEvidence: (row, _look, _recorded, own, optional) => {
      if (row.id === item.id) own.set(item.id, [source]);
      if (row.id === peer.id) optional.set(peer.id, [source]);
    },
    settleOwn: async (_rows, _own, _last, _policy, _extra, _wide, recovery) => {
      const queue = recovery && 'queue' in recovery ? recovery.queue : undefined;
      if (queued) queue?.set(item.id, new Set([source.docId]));
      return queued && queue ? [item] : [];
    },
    search: async (rows) => {
      searched.push(...rows.map(({ id }) => id));
    },
  });

  await checklistRun.run({ refusal, keep: () => expect.unreachable() }, () => work([item, peer, fallback]));
  expect(searched).toEqual(queued ? [] : [fallback.id]);
});
