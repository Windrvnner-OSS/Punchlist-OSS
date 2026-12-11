// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { BatchResult } from '../../src/backend/agentCheck';
import { makePlaceChecklistBatch, snapshotChecklistPlacement } from '../../src/backend/checklistSettlement';
import {
  agreement, checklistWriteEvents, knownLossWork, license, notice, oversizedNotice, oversizedRefusal,
  permit, seedNamedWork, terms,
} from './checklistKnownLossKit';
import { wantedChecklistDocs } from './checklistSelectionKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

it('forwards pre-search survivor reads to final replacement settlement', async () => {
  const snapshot = snapshotChecklistPlacement(
    new Map([[terms.id, new Set([agreement.docId])]]), new Map([[terms.id, new Set([license.docId])]]));
  const settle = vi.fn<Parameters<typeof makePlaceChecklistBatch>[0]['settle']>(async () => []);
  const place = makePlaceChecklistBatch({
    keep: async () => expect.unreachable(), unreplaced: async () => expect.unreachable(),
    trail: new Map(), gap: async () => expect.unreachable(), select: () => [license], settle,
  });
  const reply: BatchResult = {
    kind: 'ok', trail: [], where: [{ doc: license.name, docId: license.docId, loc: 'p. 1' }],
  };
  const out = new Map([[terms.id, reply], [permit.id, reply]]);
  await place([terms, permit], out, snapshot);
  expect(settle.mock.calls[0][2]).toBe(snapshot);
  await place([permit], out, snapshot);
  expect(settle.mock.calls[1][2]).toBeUndefined();
});

it('keeps an oversized named input unsettled after the search only repeats already verified support', async () => {
  const shared = new Mem();
  seedNamedWork(shared);
  const events = checklistWriteEvents(shared);
  const reads = agentReads({ d1: [license, agreement] });
  const check = setup((call) => {
    const rows = itemsIn(call);
    const names = sentNames(call);
    if (call.model === 'standard' && names.includes(agreement.name)) throw oversizedRefusal();
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: [agreement, license] }, {
    shared, width: 3, checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
    agent: (call) => {
      if (call.prompt.includes('This is turn 1 of')) events.push('search terms');
      return reads(call);
    },
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(events.filter((event) => event !== 'write permit ok')).toEqual(['search terms', 'write terms unsettled']);
    const owner = checkLines(shared).find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({
      result: 'unsettled', docs: [license.docId], why: expect.stringContaining(oversizedNotice),
    });
  } finally {
    await check.ai.close();
  }
});

it.each([['oversized', oversizedNotice], ['upload', notice]] as const)(
  'accepts verified new support while keeping the %s loss notice', async (stage, why) => {
    const replacement = doc(4, 'Executed Contract.pdf');
    const check = knownLossWork(stage, undefined, replacement);
    try {
      await deal(check.repo);
      val(await check.ai.checkAll({ dealId: 'd1' }));
      expect(check.events.filter((event) => !event.startsWith('ask '))).toEqual([
        'write permit ok', 'search terms', 'write terms ok',
      ]);
      expect(checkLines(check.shared).find(({ item }) => item === terms.id)).toMatchObject({
        result: 'ok', docs: [replacement.docId], why,
      });
    } finally {
      check.restoreSelection();
      await check.ai.close();
    }
  },
);

it.each([
  ['closed', 'The folder Legal could not be opened on this PC.'],
  ['unreachable', 'The documents chosen for it could not be opened on this PC: Agreement.pdf.'],
] as const)('keeps exact closed and unreachable preparation notices for an owner without a surviving source',
  async (availability, why) => {
    const shared = new Mem();
    const records = [agreement, license];
    seedNamedWork(shared, undefined, false, [license.docId], [license.docId], [agreement.docId]);
    let dropped = false;
    const check = setup((call) => ({
      items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })),
    }), { d1: records }, {
      shared, width: 3, checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
      docs: withEvidenceDocs({
        attachedRoom: () => 'Attachments', records: () => records,
        wanted: async (_dealId, ids) => {
          if (ids.includes(agreement.docId)) dropped = true;
          return wantedChecklistDocs([license])('d1', ids);
        },
        away: (_dealId, ids) => ids.filter((id) => dropped && id === agreement.docId),
        shut: (_dealId, ids) => new Map(ids.flatMap((id) =>
          dropped && availability === 'closed' && id === agreement.docId ? [[id, 'Legal']] : [])),
      }),
    });
    try {
      await deal(check.repo);
      val(await check.ai.checkAll({ dealId: 'd1' }));
      const lines = checkLines(shared);
      expect(lines.find(({ item }) => item === permit.id)).toMatchObject({ result: 'unsettled', why });
      const peer = lines.find(({ item }) => item === terms.id);
      expect(peer).toMatchObject({ result: 'ok', docs: [license.docId] });
      expect(peer?.why).toBeUndefined();
    } finally {
      await check.ai.close();
    }
  },
);
