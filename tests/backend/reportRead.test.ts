// @vitest-environment node
import { expect, it } from 'vitest';
import { deal, doc, setup, val, type Call } from './reviewKit';

it.each([
  [2, 'partial'],
  [2, 'complete'],
  [120, 'partial'],
  [120, 'complete'],
] as const)('report with %i issues handles a %s citation correction', async (count, correction) => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const exact = 'The report flags a missing consent.';
  const issues = Array.from({ length: count }, (_, index) => ({
    title: `Unresolved consent for parcel ${index + 1}`,
    body: [`The independent engineer flagged an unresolved consent for parcel ${index + 1}. [1]`],
    sources: [{ doc: report.docId, page: 1, ...(index ? { quote: exact } : {}) }],
  }));
  const corrected = {
    ...issues[0],
    title: 'Construction consent remains open for parcel 1',
    sources: [{ doc: report.docId, page: 1, quote: exact }],
  };
  const s = setup(() => ({}), { d1: [report] }, {
    checklist: () => ({ broad: [], product: [], sector: [] }),
  });
  const reads: Call[] = [];
  s.svc.reports = (call) => {
    if (!call.prompt.includes('List every issue')) {
      return JSON.stringify({ reports: [report.docId], unsure: [] });
    }
    reads.push(call);
    const retry = correction === 'complete' ? [corrected, ...issues.slice(1)] : [corrected];
    return JSON.stringify({ advisor: 'Independent engineer', issues: reads.length === 1 ? issues : retry });
  };
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  expect(reads).toHaveLength(2);
  expect(reads[1].prompt).toContain('Send the whole reply again');
  const rows = val(await s.repo.list('finding', 'd1')).map(({ envelope }) => envelope.data);
  expect(rows).toHaveLength(count);
  const first = correction === 'complete' ? corrected : issues[0];
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({
      title: first.title,
      body: first.body,
      sources: [expect.objectContaining(correction === 'complete' ? { quote: exact } : { quoteUnconfirmed: true })],
    }),
    ...issues.slice(1).map(({ title, body }) => expect.objectContaining({
      title, body, sources: [expect.objectContaining({ quote: exact })],
    })),
  ]));
});
