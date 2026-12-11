// @vitest-environment node
import { expect, it } from 'vitest';
import {
  makePlaceChecklistBatch, makeSettleReply, snapshotChecklistPlacement,
} from '../../src/backend/checklistSettlement';
import { agreement, license, terms } from './checklistKnownLossKit';
import { doc } from './reviewKit';

it('vetoes a different missing named arrival on replacement without routing again', async () => {
  const queue = new Map<string, ReadonlySet<string>>();
  const replacement = doc(4, 'Executed Contract.pdf');
  const where = [{ doc: replacement.name, docId: replacement.docId, loc: 'p. 1' }];
  const writes: string[] = [];
  const searches: string[] = [];
  let missing = [agreement.docId];
  const settle = makeSettleReply({
    accept: async (reply) => reply,
    unreadNamedLossIds: () => new Set(missing),
    missingArrival: (_item, waived) => {
      expect(waived).toEqual(new Set([agreement.docId]));
      return missing.some((id) => !waived?.has(id));
    },
    leaveForArrival: async ({ id }) => { writes.push(id); },
    pass: async () => expect.unreachable('The replacement did not read the second named arrival'),
    raise: async () => expect.unreachable(),
    needs: new Map(),
    gap: async () => expect.unreachable(),
    weak: async () => expect.unreachable(),
  });
  const place = makePlaceChecklistBatch({
    keep: async () => expect.unreachable(),
    unreplaced: async () => expect.unreachable(),
    trail: new Map(),
    gap: async () => expect.unreachable(),
    select: () => [replacement],
    settle: async (items, chosen, recovery) => {
      expect(chosen.get(terms.id)).toEqual([replacement]);
      for (const item of items) {
        if (await settle(item, { kind: 'ok', where }, true, undefined, recovery)) searches.push(item.id);
      }
      return [];
    },
  });

  if (await settle(terms, { kind: 'ok', where: [] }, false, undefined, { queue })) searches.push(terms.id);
  expect(writes).toEqual([]);
  missing = [agreement.docId, license.docId];
  await place([terms], new Map([[terms.id, { kind: 'ok', where, trail: [] }]]),
    snapshotChecklistPlacement(queue, new Map()));

  expect(searches).toEqual([terms.id]);
  expect(writes).toEqual([terms.id]);
  expect(queue).toEqual(new Map([[terms.id, new Set([agreement.docId])]]));
});
