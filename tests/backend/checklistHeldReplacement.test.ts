// @vitest-environment node
import { expect, it, vi } from 'vitest';
import * as selection from '../../src/backend/comparisonEvidence';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

const replacement = doc(3, 'Executed Agreement.pdf');
const exhibit = doc(4, 'Exhibit.pdf');
const failure = 'The pages could not be read.';

it.each([false, true])('evaluates routed evidence without bypassing a new hold (%s)', async (newLoss) => {
  const records = [agreement, license, replacement, ...(newLoss ? [exhibit] : [])];
  const shared = new Mem();
  seedNamedWork(shared, records.map(({ docId }) => docId), true);
  let selecting = false;
  const select = selection.selectComparisonEvidence;
  const spy = vi.spyOn(selection, 'selectComparisonEvidence').mockImplementation((...args) => {
    selecting = true;
    try {
      return select(...args);
    } finally {
      selecting = false;
    }
  });
  const docs = withEvidenceDocs({
    records: () => selecting ? [license, replacement] : records,
    attachedRoom: () => 'Attachments',
    all: () => new Map(records.map((record) => [record.docId,
      record === agreement || record === exhibit ? { ...record, readError: failure } : record])),
    wanted: async (_deal, ids) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from(name) })),
  });
  const asks: string[][] = [];
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    asks.push(sentNames(call));
    return { items: rows.map(({ tag }) => ({
      id: tag, result: 'ok', where: [quotedPlace(tag === terms.id ? replacement.docId : license.docId)],
    })) };
  }, { d1: records }, {
    docs, shared, width: 3, installId: 'office',
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
    agent: ({ prompt }) => {
      const sources = newLoss ? [replacement, exhibit] : [replacement];
      if (prompt.includes('This is turn 1 of')) {
        return { tool: 'read', docs: sources.map(({ name }) => `vdr/${name}`) };
      }
      return { items: [{ id: terms.id, result: 'ok', where: sources.map(({ docId }) => quotedPlace(docId)) }] };
    },
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(asks).toEqual(newLoss ? [[license.name]] : [[license.name], [replacement.name]]);
    const lines = checkLines(shared);
    const owner = lines.find(({ item }) => item === terms.id);
    if (newLoss) {
      expect(owner).toMatchObject({ result: 'unsettled', docs: [] });
      expect(owner?.why).toContain(`Exhibit.pdf: ${failure}`);
    } else {
      expect(owner).toMatchObject({
        result: 'ok', docs: [replacement.docId], where: [{ docId: replacement.docId }],
      });
      expect(owner?.why).not.toContain('A named arrival was not read.');
    }
    expect(owner?.why?.split(`Agreement.pdf: ${failure}`)).toHaveLength(2);
    expect(lines.find(({ item }) => item === permit.id)?.why).toBeUndefined();
  } finally {
    spy.mockRestore();
    await check.ai.close();
  }
});
