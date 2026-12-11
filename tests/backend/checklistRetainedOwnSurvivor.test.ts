// @vitest-environment node
import { expect, it } from 'vitest';
import { license, permit, terms } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';
import { quotedPlace } from './ownReadsKit';

it('withholds a retained peer-supported verdict when its only own read is lost during correction', async () => {
  const reason = 'Permit.pdf: The copy left this PC.';
  let correcting = false;
  let corrected = false;
  let correctionChecks = 0;
  const { asks, ownerLines, peerLines } = await runPlacement({
    reply: (tag) => {
      if (tag === permit.id) return { result: 'ok', where: [quotedPlace(permitSource.docId)] };
      if (correcting) {
        corrected = true;
        return { result: 'more', need: 'Signed permit' };
      }
      correcting = true;
      return {
        result: 'ok', where: [quotedPlace(permitSource.docId), { ...quotedPlace(license.docId), page: 0 }],
      };
    },
    docs: {
      confirmPresent: async (_deal, ids) => {
        // The correction reply passes its presence check before the own file disappears.
        const missing = corrected && ids.includes(license.docId) && ++correctionChecks > 1;
        return {
          present: ids.filter((id) => !missing || id !== license.docId),
          missing: missing ? [{ docId: license.docId, reason }] : [],
        };
      },
    },
  });
  expect(asks.map(({ rows }) => rows)).toEqual([[terms.id, permit.id], [terms.id]]);
  expect(ownerLines).toMatchObject([{ result: 'unsettled', docs: [], why: reason }]);
  expect(peerLines).toMatchObject([{ result: 'ok', where: [{ docId: permitSource.docId }] }]);
});
