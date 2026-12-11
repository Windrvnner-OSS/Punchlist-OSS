// @vitest-environment node
import { expect, it } from 'vitest';
import { makeSettleOwn } from '../../src/backend/checklistSettlement';
import { optionalChecklistRead } from '../../src/backend/checklistReadPolicy';
import { items } from './arrivalEvidenceKit';
import { nineSources } from './ownReadsKit';

it('uses the explicit wide policy without changing packed settlement or repeating a read', async () => {
  const [narrow, wide] = items;
  const chosen = new Map([[narrow.id, nineSources.slice(0, 1)], [wide.id, nineSources]]);
  const policy = optionalChecklistRead;
  const wideOverride = { policy, requireComplete: true };
  const reads: unknown[] = [];
  const settleOwn = makeSettleOwn({
    heldOwn: new Map(),
    hold: async () => expect.unreachable(),
    width: 2,
    readWide: async (rows, _chosen, widePolicy, requireComplete) => {
      reads.push([rows.map(({ id }) => id), widePolicy, requireComplete]);
      return new Map();
    },
    settleReply: async () => false,
    settle: async (rows, _docs, _last, _chosen, packedPolicy) => {
      reads.push([rows.map(({ id }) => id), packedPolicy.requireComplete]);
      return [];
    },
  });
  await settleOwn([narrow, wide], chosen, true, policy, undefined, wideOverride);
  expect(reads).toEqual([[[wide.id], policy, true], [[narrow.id], false]]);
});
