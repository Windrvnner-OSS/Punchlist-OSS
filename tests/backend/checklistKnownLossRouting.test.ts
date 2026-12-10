// @vitest-environment node
import { expect, it } from 'vitest';
import {
  linkComparisonUploadLoss, recordSelectedChecklistIds, recordUploadLoss, unreadSelectedChecklistLosses,
} from '../../src/backend/checklistLosses';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { quotedPlace } from './ownReadsKit';

const uploadError = 'The pages could not be read.';
const notice = `Agreement.pdf: stand-in (standard): ${uploadError}`;

function knownLossWork() {
  const shared = new Mem();
  seedNamedWork(shared);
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
  }, { d1: [agreement, license] }, {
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
  return { ...check, shared, events };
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
