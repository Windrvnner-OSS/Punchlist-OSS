// @vitest-environment node
import { expect, it } from 'vitest';
import {
  linkComparisonUploadLoss, recordSelectedChecklistIds, recordUploadLoss, unreadSelectedChecklistLosses,
} from '../../src/backend/checklistLosses';
import {
  agreement, knownLossWork, license, notice, oversizedNotice, permit, terms, uploadError,
} from './checklistKnownLossKit';
import { checkLines, deal, doc, val } from './reviewKit';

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

it.each(['selection', 'empty', 'departure'] as const)('searches once after named source loss (%s)', async (stage) => {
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

it('routes a named arrival refused during Standard without writing an interim verdict', async () => {
  const check = knownLossWork('oversized');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events.filter((event) => !event.startsWith('ask '))).toEqual([
      'write permit ok', 'search terms', 'write terms unsettled',
    ]);
    expect(check.events).toContain('ask terms,permit Agreement.pdf,Permit.pdf');
    expect(check.events).toContain('ask terms,permit Permit.pdf');
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({
      result: 'unsettled', docs: [license.docId], why: oversizedNotice, trail: [{ q: 'signed agreement', n: 1 }],
    });
    expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'ok', docs: [license.docId] });
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});
