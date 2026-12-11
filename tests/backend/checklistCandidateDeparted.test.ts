// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as evidenceSelection from '../../src/backend/evidenceSelection';
import { MemoryFailures } from '../adapters/failures';
import { agreement, license, notice, uploadError } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';
import { doc } from './reviewKit';

it('records an unreadable candidate but not a departed candidate selected for the same row', async () => {
  const departed = doc(4, 'Schedule.pdf');
  const records = [departed, agreement, license, permitSource];
  const failures = new MemoryFailures();
  let placed = false;
  let selecting = false;
  const select = evidenceSelection.selectEvidence;
  const spy = vi.spyOn(evidenceSelection, 'selectEvidence').mockImplementation((docs, dealId, ids, room) => {
    selecting = placed && (ids.explicit.includes(departed.docId) || ids.candidates.includes(departed.docId));
    try {
      return select(docs, dealId, ids, room);
    } finally {
      selecting = false;
    }
  });

  try {
    const { ownerLines, peerLines } = await runPlacement({
      owner: [departed, agreement, license],
      records,
      failures,
      placed: () => { placed = true; },
      docs: {
        records: () => selecting ? [license, permitSource] : records,
        goneRecords: () => selecting ? [departed] : [],
        all: () => new Map(records.map((record) => [
          record.docId,
          selecting && record === agreement ? { ...record, readError: `stand-in (standard): ${uploadError}` } : record,
        ])),
      },
    });
    expect(ownerLines).toMatchObject([{ result: 'ok', docs: [license.docId], why: notice }]);
    expect(peerLines[0]?.why).toBeUndefined();
    const candidateNotices = failures.lines.filter(({ what, id }) =>
      what === 'document presence' && (id === agreement.docId || id === departed.docId));
    expect(candidateNotices.map(({ id, cause }) => ({ id, cause }))).toEqual([
      { id: agreement.docId, cause: notice },
    ]);
  } finally {
    spy.mockRestore();
  }
});
