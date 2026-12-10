import { vi } from 'vitest';
import * as selection from '../../src/backend/comparisonEvidence';
import type { DocRecord } from '../../src/backend/documents';
import { ATTACHED } from '../../src/backend/roomPath';
import {
  agreement, license, oversizedRefusal, permit, seedNamedWork, terms, uploadError,
} from './checklistKnownLossKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { doc, itemsIn, Mem, sentNames, setup } from './reviewKit';

export function unnamedLossWork(
  kind: 'upload' | 'live' | 'oversized' | 'in flight' | 'at acceptance', wide = false, ownerLook?: DocRecord[],
) {
  let confirmingReply = false;
  let confirmations = 0;
  const shared = new Mem();
  const optionalOwner = kind === 'in flight' || kind === 'at acceptance';
  const attachment = optionalOwner ? agreement : { ...agreement, folder: ATTACHED };
  const peer = optionalOwner ? { ...license, folder: ATTACHED } : license;
  const extra = ownerLook?.filter(({ docId }) => docId !== agreement.docId && docId !== license.docId) ?? [];
  const records = [attachment, peer, ...extra, ...(wide ? [doc(9, 'Other.pdf')] : [])];
  const ids = records.map(({ docId }) => docId);
  seedNamedWork(shared, ids, false, [], ownerLook?.map(({ docId }) => docId) ?? ids);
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
    confirmPresent: async (_deal, ids) => {
      const lost = confirmingReply && ids.includes(agreement.docId)
        && ++confirmations > (kind === 'at acceptance' ? 1 : 0);
      return {
        present: ids.filter((id) => !lost || id !== agreement.docId),
        missing: lost ? [{ docId: agreement.docId, reason: `${agreement.name}: ${uploadError}` }] : [],
      };
    },
    attachedRoom: () => 'Attachments',
    wanted: async (_deal: string, wanted: readonly string[]) => records.filter(({ docId }) => wanted.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  const refusal = oversizedRefusal();
  const check = setup((call) => {
    if (kind === 'oversized' && call.model === 'standard' && sentNames(call).includes(attachment.name)) throw refusal;
    if (optionalOwner && sentNames(call).includes(attachment.name)) confirmingReply = true;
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
