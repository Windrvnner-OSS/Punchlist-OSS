// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistReplySettler } from '../../src/backend/checklistEvidence';
import type { HandfulOptions, Seen } from '../../src/backend/ownReads';
import { items } from './arrivalEvidenceKit';
import { nineSources, quotedPlace } from './ownReadsKit';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { checkLines, deal, itemsIn, Mem, setup, val } from './reviewKit';

it('keeps continuation independent of hold across Standard, correction and Thorough', async () => {
  const rows = items.slice(0, 2);
  const chosen = new Map(rows.map(({ id }) => [id, nineSources]));
  const attempt = { holdBeforeAsk: false, onReplyLoss: 'legacy-empty' as const };
  const policy = { attempt, continueChosen: true, requireComplete: false };
  const asks: { model: string; options: HandfulOptions }[] = [];
  const settle = checklistReplySettler({
    standard: 'standard', thorough: 'thorough', standardRoom: () => undefined, readFor: new Map(),
    ask: async (asked, _docs, model, options) => {
      asks.push({ model, options });
      return new Map(asked.map(({ id }, index): [string, Seen] => [id, asks.length <= 3
        ? { kind: 'weak', why: 'No verdict', unasked: asks.length === 1 && index === 0 }
        : { kind: 'none', need: 'Signed agreement' }]));
    },
  });
  await settle(rows, nineSources, true, chosen, policy);
  expect(asks.map(({ model }) => model)).toEqual(['standard', 'standard', 'standard', 'thorough']);
  for (const { options } of asks) {
    expect(options).toMatchObject({ track: true, chosen, attempt, continueChosen: true });
    expect(options.own).toBeUndefined();
  }
  expect(asks[2].options.redo?.has(rows[1].id)).toBe(true);
  expect(asks[3].options.fix).toBe(false);
});

it('pools named and candidate owners in a narrow Standard read', async () => {
  const shared = new Mem();
  seedNamedWork(shared);
  const askRows: string[][] = [];
  const check = setup((call) => {
    const rows = itemsIn(call).map(({ tag }) => tag);
    if (rows.length && call.model === 'standard') askRows.push(rows);
    return { items: rows.map((id) => ({ id, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: [agreement, license] }, {
    shared, width: 3, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(askRows).toEqual([[terms.id, permit.id]]);
    const lines = checkLines(shared);
    const ownerDocs = [terms, permit].map(({ id }) => lines.find(({ item }) => item === id)?.docs?.slice().sort());
    expect(ownerDocs).toEqual([[agreement.docId, license.docId], [license.docId]]);
  } finally {
    await check.ai.close();
  }
});
