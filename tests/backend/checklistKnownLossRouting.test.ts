// @vitest-environment node
import { expect, it, vi } from 'vitest';
import {
  linkComparisonUploadLoss, recordSelectedChecklistIds, recordUploadLoss, unreadSelectedChecklistLosses,
} from '../../src/backend/checklistLosses';
import * as selection from '../../src/backend/comparisonEvidence';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';

const uploadError = 'The pages could not be read.';
const notice = `Agreement.pdf: stand-in (standard): ${uploadError}`;

type LossStage = 'upload' | 'selection' | 'empty' | 'departure';
const departed = doc(3, 'Schedule.pdf');

function knownLossWork(stage: LossStage = 'upload') {
  const shared = new Mem();
  const records = stage === 'departure' ? [agreement, license, departed] : [agreement, license];
  const named = stage === 'departure' ? [agreement.docId, departed.docId] : [agreement.docId];
  seedNamedWork(shared, records.map(({ docId }) => docId), stage === 'empty', named);
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const selectionLoss = stage === 'upload' ? undefined :
    vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
      selecting = true;
      try {
        return select(...args);
      } finally {
        selecting = false;
      }
    });
  const docs = stage === 'upload' ? undefined : withEvidenceDocs({
    records: () => selecting ? [license] : records,
    all: () => new Map(records.map((record) => [record.docId,
      record === agreement ? { ...agreement, readError: uploadError } : record])),
    onDeal: () => (record) => !selecting || record !== departed,
    attachedRoom: () => 'Attachments',
    wanted: async (_deal, ids) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  const events: string[] = [];
  const append = shared.append.bind(shared);
  shared.append = (name, text) => {
    append(name, text);
    if (!name.startsWith('checks-')) return;
    const { item, result } = JSON.parse(text);
    if (item && result) events.push(`write ${item} ${result}`);
  };
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    events.push(`ask ${rows.map(({ tag }) => tag).join(',')} ${sentNames(call).join(',')}`);
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: records }, {
    ...(docs ? { docs } : {}),
    agent: (call) => {
      if (call.prompt.includes('This is turn 1 of')) {
        events.push('search terms');
        return { tool: 'find', query: 'signed agreement' };
      }
      return { items: [{ id: terms.id, result: 'gap', need: 'Signed agreement' }] };
    },
    shared, width: 3, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (input.name.endsWith(agreement.name)) {
      throw Object.assign(new Error(uploadError), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
  return { ...check, shared, events, restoreSelection: () => selectionLoss?.mockRestore() };
}

it('searches once for a lost named arrival without a replacement', async () => {
  const check = knownLossWork();
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual([
      'ask terms,permit Permit.pdf', 'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    expect(owner?.why?.split(notice)).toHaveLength(2);
    expect(owner?.trail).toEqual([{ q: 'signed agreement', n: 1 }]);
    const peer = lines.find(({ item }) => item === permit.id);
    expect(peer).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(peer?.why).toBeUndefined();
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});

it.each(['selection', 'empty', 'departure'] as const)('searches once when a named source is lost at %s selection', async (stage) => {
  const check = knownLossWork(stage);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const asked = stage === 'empty' ? 'permit' : 'terms,permit';
    expect(check.events).toEqual([
      `ask ${asked} Permit.pdf`, 'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    const exact = `Agreement.pdf: ${uploadError}`;
    expect(owner?.why?.split(exact)).toHaveLength(2);
    if (stage === 'departure') expect(owner?.why?.split('Schedule.pdf left the deal.')).toHaveLength(2);
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(lines.find(({ item }) => item === permit.id)?.why).toBeUndefined();
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});

it('routes a named comparison when its selected clean upload failed', () => {
  const ledger = new Map();
  const comparison = doc(4, 'Agreement Blackline.pdf');
  const cleanKey = `deal/${agreement.docId}`;
  recordSelectedChecklistIds(ledger, 'deal', terms.id, [comparison.docId, agreement.docId, license.docId]);
  recordUploadLoss(ledger, cleanKey, { kind: 'upload', name: agreement.name, reason: new Error(uploadError) });
  linkComparisonUploadLoss(ledger, `deal/${comparison.docId}`, comparison.name, cleanKey);
  expect(unreadSelectedChecklistLosses(ledger, 'deal', terms.id, [comparison.docId], new Set([license.docId])))
    .toEqual(new Set([comparison.docId]));
});
