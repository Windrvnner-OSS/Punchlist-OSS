// @vitest-environment node
import { expect, it } from 'vitest';
import { tooLong } from '../../src/backend/limits';
import { agreement, license, permit, terms } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';
import { quotedPlace } from './ownReadsKit';
import { doc, sentNames } from './reviewKit';

async function placeWithSuffixLoss() {
  const peerSource = doc(4, 'Schedule.pdf');
  const reason = 'Permit Conditions.pdf: The copy left this PC.';
  let suffixAnswered = false;
  const result = await runPlacement({
    owner: [agreement, license, permitSource], peer: [peerSource], width: 4,
    reply: (_tag, call) => {
      const names = sentNames(call);
      if (names.length > 2) throw tooLong('These files do not fit together.', 400);
      if (names.includes(agreement.name)) return { result: 'more', need: 'The executed schedule' };
      suffixAnswered = true;
      return { result: 'ok', where: [quotedPlace(peerSource.docId)] };
    },
    docs: {
      confirmPresent: async (_deal, ids) => {
        const lost = suffixAnswered && ids.includes(permitSource.docId);
        return {
          present: ids.filter((id) => !lost || id !== permitSource.docId),
          missing: lost ? [{ docId: permitSource.docId, reason }] : [],
        };
      },
    },
  });
  return { ...result, peerSource, reason };
}

it('keeps a split verdict on a peer citation when earlier uncited own reads survive', async () => {
  const { asks, ownerLines, peerSource, reason } = await placeWithSuffixLoss();
  const rows = [terms.id, permit.id];
  expect(asks).toEqual([
    { rows, names: [agreement.name, permitSource.name, license.name, peerSource.name] },
    { rows: [terms.id], names: [agreement.name, license.name] },
    { rows, names: [permitSource.name, peerSource.name] },
  ]);
  expect(ownerLines).toMatchObject([{
    result: 'ok', docs: [agreement.docId, license.docId, peerSource.docId],
    where: [{ docId: peerSource.docId }], why: reason,
  }]);
});

it('does not give the peer the owner’s notice from the shared suffix ask', async () => {
  const { ownerLines, peerLines, peerSource, reason } = await placeWithSuffixLoss();
  expect(ownerLines[0].why).toBe(reason);
  expect(peerLines).toMatchObject([{
    result: 'ok', docs: [peerSource.docId], where: [{ docId: peerSource.docId }],
  }]);
  expect(peerLines[0].why).toBeUndefined();
});
