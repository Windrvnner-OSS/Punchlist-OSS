// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { deal, val, Mem } from './reviewKit';
import { checklist, recs, script, setupReports } from './reportsFixtures';

describe('third-party reports in the app’s checks', () => {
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
