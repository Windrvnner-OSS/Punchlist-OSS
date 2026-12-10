import { vi } from 'vitest';
import * as selection from '../../src/backend/comparisonEvidence';
import { ATTACHED } from '../../src/backend/roomPath';
import { agreement, license, permit, seedNamedWork, terms, uploadError } from './checklistKnownLossKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { doc, itemsIn, Mem, setup } from './reviewKit';

export function unnamedLossWork(wide = false) {
  const shared = new Mem();
  const attachment = { ...agreement, folder: ATTACHED };
  const records = [attachment, license, ...(wide ? [doc(9, 'Other.pdf')] : [])];
  const ids = records.map(({ docId }) => docId);
  seedNamedWork(shared, ids, false, [], ids);
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const selectionLoss = vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
    selecting = true;
    try {
      return select(...args);
    } finally {
      selecting = false;
    }
  });
  const docs = withEvidenceDocs({
    records: () => selecting ? records.slice(1) : records,
    all: () => new Map(records.map((record) => [record.docId,
      record === attachment ? { ...record, readError: uploadError } : record])),
    attachedRoom: () => 'Attachments',
    wanted: async (_deal: string, wanted: readonly string[]) => records.filter(({ docId }) => wanted.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  const check = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })),
  }), { d1: records }, {
    docs, shared, width: wide ? 1 : 3, installId: 'office',
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  return { ...check, shared, restoreSelection: () => selectionLoss.mockRestore() };
}
