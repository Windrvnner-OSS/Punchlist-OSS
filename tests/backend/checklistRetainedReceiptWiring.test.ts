// @vitest-environment node
import { expect, it } from 'vitest';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { wantedChecklistDocs } from './checklistSelectionKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { checkLines, deal, itemsIn, Mem, setup, val } from './reviewKit';

it('reconfirms a retained Standard receipt after correction and drops its departed citation', async () => {
  const shared = new Mem();
  const records = [agreement, license];
  seedNamedWork(shared, records.map(({ docId }) => docId), false, [license.docId], records.map(({ docId }) => docId));
  const reason = 'Agreement.pdf: The copy left this PC.';
  let calls = 0;
  const docs = withEvidenceDocs({
    records: () => records,
    wanted: wantedChecklistDocs(records),
    attachedRoom: () => 'Attachments',
    confirmPresent: async (_deal: string, ids: readonly string[]) => {
      if (calls < 2) return { present: [...ids], missing: [] };
      return {
        present: ids.filter((id) => id !== agreement.docId),
        missing: ids.includes(agreement.docId) ? [{ docId: agreement.docId, reason }] : [],
      };
    },
  });
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    calls += 1;
    return { items: rows.map(({ tag }) => {
      if (tag === permit.id) return { id: tag, result: 'ok', where: [quotedPlace(license.docId)] };
      if (calls > 1) return { id: tag, result: 'more', need: 'Signed agreement' };
      return {
        id: tag, result: 'ok', where: [quotedPlace(agreement.docId), { ...quotedPlace(license.docId), page: 0 }],
      };
    }) };
  }, { d1: records }, {
    docs, shared, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(calls).toBe(2);
    expect(checkLines(shared).filter(({ item }) => item === terms.id)).toMatchObject([
      { result: 'unsettled', docs: [], why: reason },
    ]);
    expect(checkLines(shared).find(({ item }) => item === terms.id)?.where).toBeUndefined();
  } finally {
    await check.ai.close();
  }
});
