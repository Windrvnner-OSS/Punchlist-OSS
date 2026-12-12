// @vitest-environment node
import { markedAgainst } from './comparisonFixture';
import { describe, it, expect } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import { doc } from './aiKit';
import type { DocRecord } from '../../src/backend/documents';
import { deal, val, Mem, namedUngiven } from './reviewKit';
import { checklist, recs, script, setupReports } from './reportsFixtures';

function reportWithLateComparison(
  records: DocRecord[], report: DocRecord, clean: DocRecord, unrelated: string, title: string,
) {
  return ({ prompt }: { prompt: string }) => {
    if (!prompt.includes('is a report by an outside advisor')) {
      const picked = prompt.includes(`${report.docId}:`);
      // The comparison outcome arrives after the sweep has picked the file.
      if (picked) records[0] = { ...report, ...markedAgainst(clean) };
      return { reports: picked ? [report.docId] : [], unsure: [] };
    }
    const rejected = namedUngiven(unrelated).test(prompt);
    const cited = namedUngiven(clean.docId).test(prompt);
    const body = rejected || cited
      ? `The permit is still open. [^1] The clean draft ${clean.docId} is unavailable.`
      : `The permit is still open per ${unrelated}. [^1]`;
    return {
      advisor: 'Independent engineer',
      issues: [{
        title, workstream: 'Technical', body: [body],
        sources: [{ doc: rejected && !cited ? clean.docId : report.docId, page: 1 }],
      }],
    };
  };
}

describe('third-party reports in the app’s checks', () => {
  it('accepts the listed clean-draft handle in a report reply and rejects unrelated ids in filenames', async () => {
    const unrelated = doc(1, 'Unrelated.pdf').docId;
    const name = `Engineering report ${unrelated}`;
    const report = doc(2, 'Engineering review.pdf', { folder: ATTACHED, rel: 'd1/office/marked.pdf' });
    const clean = doc(3, `${name}.pdf`, { folder: ATTACHED, rel: 'd1/office/clean.pdf' });
    const other = doc(4, clean.name, { folder: ATTACHED, rel: 'd1/laptop/copy.pdf' });
    const permits = Array.from({ length: 2_000 }, (_, index) => doc(10 + index, `Permit ${index + 1}.pdf`));
    const records = [report, clean, other, ...permits];
    const title = 'Unconfirmed permit';
    const s = setupReports(script, { d1: records }, {
      shared: new Mem(), installId: 'pc1', checklist,
      reports: reportWithLateComparison(records, report, clean, unrelated, title),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    const reads = s.reportCalls.filter((call) => call.prompt.includes('is a report by an outside advisor'));
    expect(reads[0]?.prompt).toContain(`its clean draft is Attachments/${clean.name} (id: ${clean.docId})`);
    const prompts = reads.map((call) => call.prompt);
    expect(prompts).toContainEqual(expect.stringMatching(namedUngiven(unrelated)));
    expect(prompts).toContainEqual(expect.stringMatching(namedUngiven(clean.docId)));
    const findings = val(await s.repo.list('finding', 'd1'));
    expect(findings.map((line) => line.envelope.data)).toContainEqual(expect.objectContaining({ title }));
  });

  it('lists attached reports by their displayed path in the sort and read prompts', async () => {
    const name = 'Independent Engineer Report.pdf';
    const path = `Attachments/${name}`;
    const report = { ...recs()[0], name, folder: '@attachments', rel: 'd1/report-install/report.pdf' };
    const s = setupReports(script, { d1: [report] }, {
      shared: new Mem(), installId: 'pc1', checklist, reports: script,
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    const sort = s.reportCalls.find((c) => c.prompt.includes('each by its id and path'));
    const read = s.reportCalls.find((c) => c.prompt.includes('is a report by an outside advisor'));
    for (const call of [sort, read]) {
      expect(call?.prompt).toContain(path);
      expect(call?.prompt).not.toMatch(/@attachments|d1\/report-install/);
    }
  });
});
