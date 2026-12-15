// @vitest-environment node
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { control } from '../../src/control';
import { Mem } from '../adapters/memRepo';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import { read } from '../../src/backend/reportRead';
import { kit, room } from './reportsFixtures';
import type { Finding } from '../../src/domain/model';
import { citedFromModel } from '../../src/domain/cite';
import { expect, it, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { deal, doc, itemsIn, setup, val, type Call } from './reviewKit';

it.each([
  [2, 'empty'],
  [2, 'partial'],
  [2, 'hollow'],
  [2, 'duplicate issue'],
  [2, 'title without body'],
  [2, 'unopenable page'],
  [2, 'moved page'],
  [2, 'reworded copy of another issue'],
  [2, 'complete'],
  [120, 'partial'],
  [120, 'hollow'],
  [120, 'duplicate issue'],
  [120, 'title without body'],
  [120, 'unopenable page'],
  [120, 'moved page'],
  [120, 'reworded copy of another issue'],
  [120, 'complete'],
] as const)('report with %i issues handles a citation correction with %s content', async (count, correction) => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const exact = 'The report flags a missing consent.';
  const issues = Array.from({ length: count }, (_, index) => ({
    title: `Unresolved consent for parcel ${index + 1}`,
    body: [`The independent engineer flagged an unresolved consent for parcel ${index + 1}. [^1]`],
    sources: [{ doc: report.docId, page: index ? 2 : 1, ...(index ? { quote: exact } : {}) }],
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
    const retry = {
      empty: [],
      partial: [corrected],
      hollow: [corrected, { sources: issues[1].sources }, ...issues.slice(2)],
      'duplicate issue': [corrected, corrected, ...issues.slice(2)],
      'title without body': [corrected, { ...issues[1], body: undefined }, ...issues.slice(2)],
      'unopenable page': [
        corrected,
        { ...issues[1], sources: [{ doc: report.docId, page: 999, quote: exact }] },
        ...issues.slice(2),
      ],
      'moved page': [
        corrected,
        { ...issues[1], sources: [{ doc: report.docId, page: 3, quote: exact }] },
        ...issues.slice(2),
      ],
      'reworded copy of another issue': [
        issues[1],
        { ...issues[1], body: [`${issues[1].body[0]} Reworded.`] },
        ...issues.slice(2),
      ],
      complete: [corrected, ...issues.slice(1)],
    }[correction];
    return JSON.stringify({ advisor: 'Independent engineer', issues: reads.length === 1 ? issues : retry });
  };
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  const rows = val(await s.repo.list('finding', 'd1')).map(({ envelope }) => envelope.data);
  expect(rows).toHaveLength(count);
  const first = correction === 'complete' ? corrected : issues[0];
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({
      title: first.title,
      body: first.body.map((paragraph) => citedFromModel(paragraph, 1)),
      sources: [expect.objectContaining(correction === 'complete' ? { quote: exact } : { quoteUnconfirmed: true })],
    }),
    ...issues.slice(1).map(({ title, body }) => expect.objectContaining({
      title, body: body.map((paragraph) => citedFromModel(paragraph, 1)),
      sources: [expect.objectContaining({ quote: exact, loc: 'p. 2' })],
    })),
  ]));
  expect(reads).toHaveLength(2);
  expect(reads[1].prompt).toContain('Send the whole reply again');
});

it('keeps both issues that share a title when a citation correction repeats one of them reworded', async () => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const exact = 'The report flags a missing consent.';
  const issue = (body: string, quote?: string) => ({
    title: 'Missing consent',
    body: [body],
    sources: [{ doc: report.docId, page: 1, ...(quote ? { quote } : {}) }],
  });
  const s = setup(() => ({}), { d1: [report] }, { checklist: () => ({ broad: [], product: [], sector: [] }) });
  let reads = 0;
  s.svc.reports = (call) => {
    if (!call.prompt.includes('List every issue')) return JSON.stringify({ reports: [report.docId], unsure: [] });
    reads++;
    const issues = reads === 1
      ? [issue('Parcel 1 consent is missing. [^1]'), issue('Parcel 2 zoning consent is missing. [^1]', exact)]
      : [
        issue('Parcel 1 consent is missing, reworded. [^1]', exact),
        issue('Parcel 1 consent is missing, again. [^1]', exact),
      ];
    return JSON.stringify({ advisor: 'Independent engineer', issues });
  };
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  const rows = val(await s.repo.list('finding', 'd1'));
  const bodies = rows.map(({ envelope }) => (envelope.data as Pick<Finding, 'body'>).body[0]);
  expect(bodies).toContainEqual(['Parcel 2 zoning consent is missing.', { cite: 1, before: ' ' }]);
});

it.each([false, true])('report and direct check save pieces (rewrite report wording: %s)', async (rewrite) => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const contract = doc(202, 'Construction Contract.pdf');
  const reportWords = 'The engineer identifies a missing consent.';
  const checkWords = 'The contract does not provide a completion guarantee.';
  const reply = (title: string, text: string, docId: string) => ({
    title, workstream: 'Legal', body: [text + ' [^1]'], sources: [{ doc: docId, page: 1, quote: text }],
  });
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'finding', ...reply('Completion guarantee', checkWords, contract.docId),
    })),
  }), { d1: [report, contract] }, {
    checklist: () => ({ broad: [{ id: 'c1', text: 'Confirm the completion guarantee' }], product: [], sector: [] }),
    flags: () => 'finding',
  });
  if (rewrite) {
    const complete = s.svc.complete.bind(s.svc);
    s.svc.complete = (input, ...rest) => {
      const prompt = input.prompt
        .replaceAll('reports by an outside advisor', 'external advisor reports')
        .replaceAll('is a report by an outside advisor', 'was prepared by an external advisor');
      return complete({ ...input, prompt }, ...rest);
    };
  }
  s.svc.reports = (call) => {
    if (!call.files.length) return JSON.stringify({ reports: [], unsure: [report.docId] });
    if (call.model === 'fast') return JSON.stringify({ report: true });
    return JSON.stringify({
      advisor: 'Independent engineer',
      issues: [reply('Missing consent', reportWords, report.docId)],
    });
  };
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  const rows = val(await s.repo.list('finding', 'd1'));
  expect(rows).toHaveLength(2);
  for (const [title, text, docId] of [
    ['Completion guarantee', checkWords, contract.docId],
    ['Missing consent', reportWords, report.docId],
  ]) {
    expect(rows.map(({ envelope }) => envelope.data)).toContainEqual(expect.objectContaining({
      title, body: [[text, { cite: 1, before: ' ' }]], sources: [expect.objectContaining({ docId, loc: 'p. 1' })],
    }));
  }
});

it('names an unrepaired report issue without dropping its valid sibling', async () => {
  const report = doc(202, 'Independent Engineer Report.pdf');
  const source = { doc: report.docId, page: 1, quote: 'Planning consent is unresolved.' };
  const valid = {
    title: 'Unresolved planning consent', body: ['Planning consent is unresolved. [^1]'], sources: [source],
  };
  const untitled = { body: ['The report flags incomplete surveys. [^1]'], sources: [source] };
  const s = setup(() => ({}), { d1: [report] }, {
    checklist: () => ({ broad: [], product: [], sector: [] }),
  });
  const reads: Call[] = [];
  s.svc.reports = (call) => {
    if (!call.prompt.includes('List every issue')) return JSON.stringify({ reports: [report.docId], unsure: [] });
    reads.push(call);
    const known = call.prompt.match(/^BEGIN DOCUMENT TEXT (f_\w+)$/m)?.[1];
    const sibling = known ? { covered: known, sources: [source] } : valid;
    return JSON.stringify({ advisor: 'Independent engineer', issues: [sibling, untitled] });
  };
  await deal(s.repo);
  const note = vi.fn();
  installErrorNotes(note);
  try {
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
  } finally {
    installErrorNotes(undefined);
  }
  expect(reads.slice(1).map(({ prompt }) => prompt).join('\n')).toContain('Issue 2: Missing title');
  const rows = val(await s.repo.list('finding', 'd1')).map(({ envelope }) => (envelope.data as Finding).title);
  expect(rows).toEqual([valid.title]);
  expect(note).toHaveBeenCalledWith(expect.objectContaining({ text: 'Issue 2: Missing title.' }));
});

it('only uses shown earlier-finding handles for still and dropped', async () => {
  const [earlier, current] = room();
  const prior = [
    { title: 'Retained issue', finding: 'f_retained' },
    { title: 'Dropped issue', finding: 'f_dropped' },
    { title: 'Unmentioned issue', finding: 'f_unmentioned' },
  ];
  const invalid = [
    '3 issues', 'See E3', 'E4', 'E1234567', 'E9007199254740993', 'E' + '9'.repeat(400),
  ];
  const { k, cites } = kit([current], {
    answer: () => ({
      issues: ['[e01extra]', ...invalid].map((still) => ({
        still, sources: [{ doc: current.docId, page: 1, quote: prior[0].title }],
      })),
      dropped: ['E2–E4', ...invalid],
    }),
  });
  const line = await read(k, current, [{ doc: earlier.docId, advisor: 'Engineer', issues: prior }], true);
  expect(line).toMatchObject({ issues: [prior[0]], dropped: [prior[1].finding] });
  expect(cites).toEqual([{ id: prior[0].finding, locs: ['p. 1'] }]);
});

it.each([true, false])('places report citations; service reads workbook ranges itself: %s', async (direct) => {
  const report = doc(201, 'Independent Engineer Report.xlsx');
  const limit = control.limits.workbookCells;
  const grid = Array.from({ length: limit + 1 }, (_, index) => [`Missing consent for parcel ${index + 1}`]);
  const sheets = [{ name: 'Issues', grid }, { name: 'Annex', grid: [['Additional consent']] }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const service = new StandInService();
  service.offered.standard = service.offered.fast;
  if (direct) Object.assign(service, { prepareWorkbook: directWorkbookReader(convert) });
  const upload = service.upload.bind(service);
  const uploaded = vi.spyOn(service, 'upload');
  if (direct) uploaded.mockImplementation(async (file) => upload({ ...file, ...await storable(file, convert) }));
  const reads: string[] = [];
  service.reports = (call) => {
    if (!call.prompt.includes('List every issue')) return JSON.stringify({ reports: [report.docId], unsure: [] });
    reads.push(...call.files.map(({ text }) => text));
    if (reads.at(-1)?.includes('Sheet "Annex" (rows 1–1')) return '{"issues":[]}';
    // The last block cannot cite row 1 even though the outline and the first call both showed it.
    const visible = direct ? [reads.at(-1)?.includes(grid[limit][0]) ? limit + 1 : limit] : [limit, limit + 1];
    if (direct && reads.length === 2) visible.push(1);
    return JSON.stringify({
      advisor: 'Independent engineer',
      issues: [{
        title: 'Missing consents',
        body: [visible.map((row, index) => ({ sentence: grid[row - 1][0], cites: [index + 1] }))],
        sources: visible.map((row) => ({
          doc: report.docId, sheet: 'Issues', cell: `A${row}`, quote: grid[row - 1][0],
        })),
      }],
    });
  };
  const s = setup(() => ({}), { d1: [report] }, {
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    checklist: () => ({ broad: [], product: [], sector: [] }),
    wanted: async (_deal, ids) => ids.includes(report.docId)
      ? [{ docId: report.docId, name: report.name, read: () => bytes }] : [],
    pageText: async (_deal, _doc, loc) => grid[Number(loc.split('!A')[1]) - 1]?.[0] ?? null,
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  const findings = val(await s.repo.list('finding', 'd1'));
  expect(reads).toHaveLength(direct ? 4 : 1);
  if (direct) {
    expect(reads[0]).toContain(grid[limit - 1][0]);
    expect(reads[0]).not.toContain(grid[limit][0]);
    expect(reads[3]).toContain('1: Additional consent');
  } else {
    expect(uploaded).toHaveBeenCalledWith(expect.objectContaining({
      name: `${report.docId}__${report.name}`, bytes,
    }));
  }
  const places = findings.flatMap(({ envelope }) => (envelope.data as Finding).sources.map(({ loc }) => loc));
  expect(places).toEqual([limit, limit + 1].map((row) => `Issues!A${row}`));
});

function workbookReport(answer: (n: number, id: string) => unknown) {
  const report = doc(201, 'Engineer.xlsx');
  const grid = Array.from({ length: control.limits.workbookCells }, (_, index) => [`Parcel ${index + 1}`]);
  const sheets = [{ name: 'Cover', grid }, { name: 'Cover$', grid: [['Permit renewal']] }];
  const prepare = directWorkbookReader(Object.assign(async () => '', { id: 'test', sheets: async () => sheets }));
  const file = { name: report.name, bytes: modelWorkbookFixture(sheets) };
  const { k, findings } = kit([report], { answer: ({ n }) => answer(n, report.docId) });
  k.prepareWorkbook = (_doc, options) => prepare(file, options);
  const send = k.send;
  k.send = async (rec, share, tier, page) => {
    const dispatch = (await send(rec, share, tier))!;
    const first = { dealId: 'd1', rec, workbook: val(await prepare(file)) };
    return { ...dispatch, sent: [page ?? first] };
  };
  return { k, report, findings };
}

it('raises a new issue at the same place only on its first report page', async () => {
  const { k, report, findings } = workbookReport((n, id) => {
    const issue = (title: string, sheet: string) => ({
      title, body: [title + ' [^1]'], sources: [{ doc: id, sheet, cell: 'A1', quote: title }],
    });
    const first = issue('Consent', 'Cover');
    return { issues: n === 1 ? [first] : [issue('Consent again', 'Cover'), issue('Consent', 'Cover$')] };
  });
  k.fit = async (text, cited) => ({
    text, invalid: [],
    sources: (cited ?? []).map(({ sheet, cell }) => ({
      doc: report.name, docId: report.docId, loc: `${sheet}!${cell}`, quote: text,
    })),
  });
  const newId = vi.spyOn(k, 'newId');
  const line = await read(k, report, [], true);
  expect(newId).toHaveBeenCalledTimes(2);
  expect([...findings.values()].map(({ title }) => title)).toEqual(['Consent', 'Consent']);
  expect(line).toMatchObject({ issues: [{ title: 'Consent' }, { title: 'Consent' }] });
});

it.each(['still', 'covered', 'not a report'])('joins report decisions across sheets (%s)', async (decision) => {
  const notReport = decision === 'not a report';
  const issue = decision === 'covered' ? { covered: 'f_renew' } : { still: 'E1' };
  const { k, report, findings } = workbookReport((n) => {
    if (notReport) return { report: false };
    return n === 1 ? { issues: [], dropped: ['E1'] } : { issues: [issue] };
  });
  const prior = { title: 'Permit renewal', finding: 'f_renew' };
  findings.set(prior.finding, { id: prior.finding, title: prior.title, report: 'earlier' });
  const line = await read(k, report, [{ doc: 'earlier', advisor: 'Engineer', issues: [prior] }], true);
  if (notReport) expect(line).toBe('not');
  else expect(line).toMatchObject({ issues: [decision === 'covered' ? issue : prior], dropped: [] });
});

it('drops a prior issue only when the partial comparison covers its entire cited page range', async () => {
  const original = doc(201, 'Engineer Report.pdf');
  const report = doc(202, 'Engineer Report Comparison.pdf');
  const prior = { title: 'Missing permit', finding: 'f_permit' };
  const { k, findings } = kit([original, report], { answer: () => ({ issues: [], dropped: ['E1'] }) });
  findings.set(prior.finding, {
    id: prior.finding, title: prior.title,
    evidence: { body: [], sources: [{ doc: original.name, docId: original.docId, loc: 'p. 2-3' }] },
  });
  k.family = () => ({
    text: '', selected: report.docId, handles: [], currentRenditions: [report.docId],
    latestBacking: { scope: 'partial', original: original.docId, originalPages: [2] },
  });
  const before = [{ doc: original.docId, advisor: 'Engineer', issues: [prior] }];
  expect(await read(k, report, before, true)).toMatchObject({ dropped: [] });
});
