// @vitest-environment node
import { expect, it } from 'vitest';
import { draftOf, families } from '../../src/backend/families';
import { deal, doc, setup } from './aiKit';
import { shownIn, subjectIn } from './relationReadFixture';

const distinct = { same: [], comparison: null, reason: 'Different sites, periods or parties.' };

function monthlyReportRoom() {
  return ['North', 'South'].flatMap((site, siteIndex) =>
    Array.from({ length: 12 }, (_, index) => {
      const period = `2026-${String(index + 1).padStart(2, '0')}`;
      const name = `Inspection report ${site} ${period}.pdf`;
      return doc(siteIndex * 12 + index + 1, name, {
        rel: `Inspections/${name}`, summary: `Monthly equipment inspection, ${site} site, ${period}.`,
      });
    }));
}

it('keeps report periods, sites and template parties separate after model relation reads', async () => {
  const reports = monthlyReportRoom();
  const corrected = doc(25, 'Inspection report North 2026-01 corrected.pdf', {
    rel: 'Inspections/Inspection report North 2026-01 corrected.pdf',
    summary: 'Monthly equipment inspection, North site, 2026-01. Corrected gauge reading.',
  });
  const agreements = ['Alder', 'Birch'].map((party, index) => {
    const name = `Supply agreement - ${party}.pdf`;
    return doc(26 + index, name, { rel: `Agreements/${name}`, summary: `Standard supply terms with ${party}.` });
  });
  const records = [...reports, corrected, ...agreements];
  const fixture = setup((call) => {
    const id = subjectIn(call.prompt);
    const peers = shownIn(call.prompt);
    if (id === corrected.docId) {
      expect(peers).toEqual(expect.arrayContaining([reports[0].docId, reports[1].docId, reports[12].docId]));
      return { ...distinct, same: [reports[0].docId], reason: 'Correction of the same site and period.' };
    }
    const party = agreements.findIndex(({ docId }) => docId === id);
    if (party !== -1) expect(peers).toContain(agreements[1 - party].docId);
    return distinct;
  }, { d1: records }, { describes: true, relate: true });
  try {
    await deal(fixture.repo);
    fixture.ai.describeSoon('d1', records.map(({ docId }) => docId));
    await fixture.ai.described('d1');
    const saved = fixture.recs.d1;
    expect(saved.map((record) => record.relations?.same)).toEqual(
      records.map((record) => record === corrected ? [reports[0].docId] : []),
    );
    const groups = families(saved.map((record) => draftOf(record)));
    expect(groups.map(({ drafts }) => new Set(drafts.map(({ docId }) => docId))))
      .toEqual([new Set([reports[0].docId, corrected.docId])]);
  } finally {
    await fixture.ai.close();
  }
});
