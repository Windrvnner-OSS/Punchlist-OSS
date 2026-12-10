import { vi } from 'vitest';
import * as selection from '../../src/backend/comparisonEvidence';
import { tooLong } from '../../src/backend/limits';
import { ATTACHED } from '../../src/backend/roomPath';
import { agreement, license, permit, seedNamedWork, terms, uploadError } from './checklistKnownLossKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { doc, itemsIn, Mem, sentNames, setup } from './reviewKit';

export const oversizedNotice = 'stand-in (standard): Agreement.pdf: too long to send: Provider file limit';

export function unnamedLossWork(kind: 'upload' | 'live' | 'oversized', wide = false) {
  const shared = new Mem();
  const attachment = { ...agreement, folder: ATTACHED };
  const records = [attachment, license, ...(wide ? [doc(9, 'Other.pdf')] : [])];
  const ids = records.map(({ docId }) => docId);
  seedNamedWork(shared, ids, false, [], ids);
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const selectionLoss = vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
    selecting = kind === 'live';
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
  const refusal = Object.assign(tooLong('Provider file limit'), { provider: 'stand-in', model: 'standard' });
  const check = setup((call) => {
    if (kind === 'oversized' && call.model === 'standard' && sentNames(call).includes(attachment.name)) throw refusal;
    return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: records }, {
    docs, shared, width: wide ? 1 : 3, installId: 'office',
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (kind === 'upload' && input.name.endsWith(attachment.name)) {
      throw Object.assign(new Error(uploadError), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
  return { ...check, shared, refusal, restoreSelection: () => selectionLoss.mockRestore() };
}
