import { expect, it } from 'vitest';
import { callLog, wrapService } from '../../src/backend/callLog';
import { Mem } from '../adapters/memRepo';
import { tooLong } from '../../src/backend/limits';
import { inlineDocuments } from '../../src/backend/inlineDocuments';
import { openAiService } from '../../src/backend/openai';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { fail } from '../../src/domain/result';
import { cellPlace, type Sheet } from '../../src/domain/sheets';
import { ask, deal, doc, finding, isFirstTurn, isTurn, searchFor, setup, val, type Call } from './aiKit';
import { fakeApi } from './claudeStandIn';
import { claudeTestService } from './claudeTestService';
import { fakeServer } from './openaiStandIn';
import { agentReads, isAgentAsk, itemsIn } from './reviewKit';
import { financialWorkbook } from './fixtures/financialWorkbook';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

const record = doc(1, 'Model.xlsx', { summary: 'A workbook' });
const records = { d1: [record] };

type DraftOptions = {
  withComment?: boolean;
  answer?: (round: number, call: Call) => object;
  prepareWorkbook?: ReturnType<typeof directWorkbookReader>;
  prompt?: string;
};

function workbookDraft(sheets: Sheet[], options: DraftOptions = {}) {
  const { withComment = false, answer, prepareWorkbook, prompt = 'Draft a response to this question' } = options;
  const bytes = modelWorkbookFixture(sheets, withComment);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const calls: Call[] = [];
  const agent = agentReads(records);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    const continuing = call.conversation && calls.some(({ conversation }) => conversation === call.conversation);
    if (!call.prompt.includes(prompt) && !continuing) return '{}';
    calls.push(call);
    return JSON.stringify({
      ...(answer ? answer(calls.length, call) : { status: 'none' }),
    });
  });
  const rawUpload = svc.upload.bind(svc);
  const service = Object.assign(svc, {
    prepareWorkbook: prepareWorkbook ?? directWorkbookReader(convert),
    async upload(file: Parameters<typeof rawUpload>[0]) {
      return rawUpload({ ...file, ...(await storable(file, convert, true)) });
    },
  });
  const { ai, repo } = setup(() => ({}), records, {
    pageText: async (_dealId, _docId, loc) => {
      const cell = cellPlace(loc);
      return cell ? sheets.find(({ name }) => name === cell.sheet)?.grid[cell.row]?.[cell.column] ?? null : null;
    },
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(record.docId)
      ? [{ docId: record.docId, name: record.name, read: () => bytes }] : [],
  });
  let created: Promise<void> | undefined;
  async function draft(questionText: string) {
    await (created ??= deal(repo));
    return ai.draft({ dealId: 'd1', questionId: 'q_new', questionText });
  }
  return { ai, repo, calls, draft, run: async (questionText: string) => val(await draft(questionText)) };
}

function request(sheet: string, first: number, last: number, left = 1, right = 3) {
  return { docs: [record.docId], sheet, rows: { first, last }, columns: { first: left, last: right } };
}

it('keeps memory edits from a range request and finds the target in row 2,001', async () => {
  const target = 'Cedar Holdings';
  const sheet = 'Deal terms';
  const grid = Array.from({ length: 2001 }, (_, index) => [index === 2000 ? target : 'Financing schedule']);
  const { ai, repo } = workbookDraft([{ name: sheet, grid }], {
    prompt: "Identify the deal's key information",
    answer: (round, call) => {
      if (round === 1 && call.prompt.includes('You may reply with just "ranges"')) {
        return { tool: 'memory', command: 'create', path: '/memories/Financing', file_text: 'Financing schedule.' };
      }
      if (round === 2) return { ranges: [request(sheet, 2001, 2001, 1, 1)] };
      if (call.files.some(({ text }) => text.includes(target))) {
        return { tool: 'memory', command: 'view', path: '/memories/Financing' };
      }
      if (call.prompt.includes('Financing schedule.')) {
        return {
          parties: [{ role: 'Target', name: target, sources: [{ doc: record.docId, sheet, cell: 'A2001',
            quote: target }] }],
        };
      }
      return { parties: [] };
    },
  });
  await deal(repo);

  const result = val(await ai.keyInformation!({ dealId: 'd1', memory: [] }));

  expect(result.parties).toMatchObject([
    { role: 'Target', name: target, sources: [{ docId: record.docId, loc: 'Deal terms!A2001' }] },
  ]);
  expect(result.changes).toEqual([{ topic: 'Financing', text: 'Financing schedule.' }]);
});

it('opens at the first page even when the question matches a late row at deal scale', async () => {
  const sheets = financialWorkbook();
  sheets[19].grid[4599][0] = 'Mezzanine coupon';
  const { run, calls } = workbookDraft(sheets);
  await run('Mezzanine coupon');
  const [call] = calls;
  expect(call.files[0].text).toContain('Sheet "Schedule 1" (rows 1–666, columns 1–3)');
  expect(call.files[0].text).not.toContain('Mezzanine coupon');
  expect(call.prompt).toContain(JSON.stringify(request('Schedule 20', 2, 5000)));
});

it('reads ranges in successive draft rounds, carries the answer, and skips the same request twice', async () => {
  const first = request('Schedule 12', 4600, 4650);
  const second = request('Schedule 20', 4999, 4999);
  const { run, calls } = workbookDraft(financialWorkbook(), {
    withComment: true,
    answer: (round) => round === 1 ? { status: 'none', text: 'Working answer.', ranges: [first] }
      : round === 2 ? { ranges: [second] } : { status: 'none', ranges: [second] },
  });
  await run('Legacy1');
  expect(calls).toHaveLength(3);
  expect(calls[1].prompt).toContain('Working answer.');
  expect(calls[1].files[0].text).toContain('Sheet "Schedule 12" (rows 4600–4650, columns 1–3)');
  expect(calls[1].files[0].text).toMatch(/^4600:/m);
  expect(calls[1].prompt).toContain(JSON.stringify(request('Schedule 12', 4651, 5000)));
  expect(calls[2].files[0].text).toContain('Schedule 20!C4999 by Reviewer & Co: Legacy1');
});

it('reassesses a finding using a citation from a requested workbook range', async () => {
  const sheets = financialWorkbook();
  const quote = sheets[11].grid[4599][0];
  const { ai, repo, calls } = workbookDraft(sheets, {
    prompt: 'Reassess this finding against the documents',
    answer: (round) => round === 1 ? { ranges: [request('Schedule 12', 4600, 4600)] } : {
      body: [[{ sentence: 'The updated schedule supports the finding.', cites: [1] }]],
      sources: [{ doc: record.docId, sheet: 'Schedule 12', cell: 'A4600', quote }],
    },
  });
  await deal(repo);
  await finding(repo, 'f_1', 'Schedule evidence', {
    sources: [{ doc: record.name, docId: record.docId, loc: 'Schedule 12!A1' }],
  });
  const result = val(await ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
  expect(result.sources).toMatchObject([{ docId: record.docId, loc: 'Schedule 12!A4600' }]);
  expect(calls).toHaveLength(2);
  expect(calls[1].files[0].text).toContain(`4600: ${quote}`);
});

it('revises a memo summary after a range-only reply', async () => {
  const { ai, repo, calls } = workbookDraft(financialWorkbook(), {
    prompt: 'Write the summary of a deal memo',
    answer: (round) => round === 1 ? { ranges: [request('Schedule 12', 4600, 4600)] }
      : { paragraphs: ['The updated schedule sets out the financing terms.'] },
  });
  await deal(repo);
  expect(val(await ai.memo!('d1')).summary).toEqual(['The updated schedule sets out the financing terms.']);
  expect(calls).toHaveLength(2);
  expect(calls[1].files[0].text).toMatch(/^4600:/m);
});

it('preserves a newly shown range when an older queued range arrives later', async () => {
  const sheets = financialWorkbook();
  const first = request('Schedule 1', 4600, 4600);
  const second = request('Schedule 1', 4700, 4700);
  const nested = request('Schedule 1', 4800, 4800);
  const { run, calls } = workbookDraft(sheets, {
    answer: (round) => {
      if (round === 1) return { ranges: [first, second] };
      if (round === 2) return { ranges: [nested] };
      if (round === 3) return { status: 'none' };
      return {
        status: 'found',
        text: [[{ sentence: 'The later schedule supports the answer.', cites: [1] }]],
        sources: [{ doc: record.docId, sheet: 'Schedule 1', cell: 'A4800', quote: sheets[0].grid[4799][0] }],
      };
    },
  });
  expect((await run('Read the schedule')).sources).toMatchObject([{ loc: 'Schedule 1!A4800' }]);
  expect(calls).toHaveLength(4);
});

it('continues an oversized request past its already shown first page', async () => {
  const allRows = request('Schedule 1', 1, 5000);
  const { run, calls } = workbookDraft(financialWorkbook(), {
    answer: (round) => round === 1 ? { ranges: [allRows] } : { status: 'none' },
  });
  await run('Read the full schedule');
  expect(calls).toHaveLength(2);
  expect(calls[1].files[0].text).toContain('Sheet "Schedule 1" (rows 667–1332, columns 1–3)');
  expect(calls[1].prompt).toContain(JSON.stringify(request('Schedule 1', 1333, 5000)));
});

it('reads two column slices from a 2,001-column sheet', async () => {
  const sheets = financialWorkbook();
  sheets.push({ name: 'Wide', grid: [['Header'], Array.from({ length: 2001 }, (_, index) => `Value ${index + 1}`)] });
  const { run, calls } = workbookDraft(sheets, {
    answer: (round) => ({ ranges: round === 1 ? [request('Wide', 2, 2, 1, 2000)]
      : [request('Wide', 2, 2, 2001, 2001)] }),
  });
  await run('Read the wide schedule');
  expect(calls).toHaveLength(3);
  expect(calls[1].files[0].text).toContain('Sheet "Wide" (rows 2–2, columns 1–2000)');
  expect(calls[1].files[0].text).not.toContain('Value 2001');
  expect(calls[2].files[0].text).toContain('2: Value 2001');
});

const validRange = request('Schedule 12', 4600, 4650);

it('returns a single range object as invalid input without reading it', async () => {
  const { run, calls } = workbookDraft(financialWorkbook(), { answer: () => ({ ranges: validRange }) });
  await run('Read the schedule');
  expect(calls).toHaveLength(2);
  expect(calls[1].files).toHaveLength(0);
  expect(calls[1].prompt).toContain(`Invalid workbook range request: ${JSON.stringify(validRange)}`);
});
it.each([
  ['an unknown document', { ...validRange, docs: [doc(2, 'Unlisted.xlsx').docId] }, doc(2, 'Unlisted.xlsx').docId],
  ['a missing sheet', request('Missing sheet', 4600, 4650), 'Missing sheet'],
  ['an invalid range entry', 'Schedule 12!A4600:C4650', 'Schedule 12!A4600:C4650'],
  ['an invalid nested range', { text: { misplaced: 'A1:ZZ5' } }, 'A1:ZZ5'],
])('returns the error for %s to the model once', async (_label, range, message) => {
  const { run, calls } = workbookDraft(financialWorkbook(), { answer: () => ({ ranges: [range] }) });
  await run('Read the schedule');
  expect(calls).toHaveLength(2);
  expect(calls[1].prompt).toContain('Workbook range read errors');
  expect(calls[1].prompt).toContain(message);
  expect(calls[1].files).toHaveLength(0);
});

it('returns a provider refusal for a requested page and lets the model continue', async () => {
  const { run, calls } = workbookDraft(financialWorkbook(), {
    answer: (round) => {
      if (round === 1) return { status: 'none', ranges: [validRange] };
      if (round === 2) throw tooLong('The provider refused this worksheet page.');
      return { status: 'none' };
    },
  });
  await run('Read the schedule');
  expect(calls).toHaveLength(3);
  expect(calls[2].files).toHaveLength(0);
  expect(calls[2].prompt).toContain('The provider refused this worksheet page.');
  expect(calls[2].prompt).toContain('Model.xlsx');
  expect(calls[2].prompt).toContain('"sheet":"Schedule 12","rows":{"first":4600,"last":4650}');
});

it('keeps both provider errors if a draft recovery prompt is also refused', async () => {
  const { draft, calls } = workbookDraft(financialWorkbook(), {
    answer: (round) => {
      if (round === 1) return { status: 'none', ranges: [validRange] };
      if (round === 2) throw tooLong('The provider refused this worksheet page.');
      throw tooLong('The provider refused the recovery prompt.');
    },
  });
  const result = await draft('Read the schedule');
  expect(calls).toHaveLength(3);
  expect(result).toMatchObject({ ok: false });
  if (result.ok) return;
  const error = JSON.stringify(result.error);
  expect(error).toContain('The provider refused this worksheet page.');
  expect(error).toContain('The provider refused the recovery prompt.');
});

it('lets the model correct an invalid coordinate after seeing the reader error', async () => {
  const outside = request('Schedule 12', 5001, 5001);
  const { run, calls } = workbookDraft(financialWorkbook(), {
    answer: (round) => round === 1 ? { ranges: [outside] }
      : round === 2 ? { ranges: [validRange] } : { status: 'none' },
  });
  await run('Read the schedule');
  expect(calls).toHaveLength(3);
  expect(calls[1].prompt).toContain('Workbook range read errors');
  expect(calls[1].prompt).toContain(JSON.stringify(request('Schedule 12', 2, 5000)));
  expect(calls[2].files[0].text).toContain('Sheet "Schedule 12" (rows 4600–4650, columns 1–3)');
});

function unprojectedWorkbook(
  sheets: Sheet[], kind: 'description' | 'report' | 'search', revise: boolean | 'refuse' | 'blank' = false,
) {
  const rec = kind === 'description' ? { ...record, summary: undefined } : record;
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const calls: Call[] = [];
  const local = revise === 'blank' ? new Mem() : undefined;
  const svc = new StandInService((call) => {
    if (isTurn(call)) {
      return JSON.stringify(isFirstTurn(call) ? searchFor('Model') : { text: 'Read.', sources: [] });
    }
    if (call.files.length) calls.push(call);
    if (kind !== 'description') return '{"text":"Read.","sources":[]}';
    if (revise === 'refuse' && calls.length === 2) throw tooLong('Provider refused row 4600');
    const ranges = revise && calls.length === 1 ? [request('Schedule 1', 4600, 4600)] : undefined;
    if (revise === 'blank') return JSON.stringify(ranges ? { summary: ' ', ranges } : { ranges: [] });
    return JSON.stringify({ summary: 'A workbook', ranges });
  });
  svc.reports = (call) => {
    if (!call.files.length) return JSON.stringify({ reports: [], unsure: [rec.docId] });
    calls.push(call);
    const ranges = calls.length === 1 ? [request('Schedule 1', 4600, 4600)] : undefined;
    return JSON.stringify(ranges ? { ranges } : { report: false });
  };
  const upload = svc.upload.bind(svc);
  const service = Object.assign(svc, {
    converse: undefined,
    prepareWorkbook: directWorkbookReader(convert),
    async upload(file: Parameters<typeof upload>[0]) {
      return upload({ ...file, ...(await storable(file, convert, true)) });
    },
  });
  const { ai, repo } = setup(() => ({}), { d1: [rec] }, {
    describes: kind === 'description',
    local, service: local ? wrapService(service, undefined, callLog(local)) : service,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(rec.docId)
      ? [{ docId: rec.docId, name: rec.name, read: () => bytes }] : [],
  });
  return { ai, repo, calls };
}

it('logs an unusable workbook summary on the reply that supplied it', async () => {
  const { ai, repo, calls } = unprojectedWorkbook(financialWorkbook(), 'description', 'blank');
  await deal(repo);
  ai.describeSoon('d1', [record.docId]);
  await ai.described('d1');
  expect(calls).toHaveLength(2);
  expect(await ai.callLog({ step: 'describe' })).toEqual([
    expect.objectContaining({
      replies: [JSON.stringify({ summary: ' ', ranges: [request('Schedule 1', 4600, 4600)] })],
      errors: [expect.stringContaining('No usable document summary')],
    }),
    expect.objectContaining({ replies: [], errors: [] }),
  ]);
});

it('returns a refused range to the description model with the earlier evidence', async () => {
  const { ai, repo, calls } = unprojectedWorkbook(financialWorkbook(), 'description', 'refuse');
  await deal(repo);
  ai.describeSoon('d1', [record.docId]);
  await ai.described('d1');
  expect(calls).toHaveLength(3);
  expect(calls[2].prompt).toContain('Provider refused row 4600');
  expect(calls[2].files[0].text).not.toMatch(/^4600:/m);
});

it.each(['description', 'report'] as const)('honors a named range on a %s read', async (kind) => {
  const { ai, repo, calls } = unprojectedWorkbook(financialWorkbook(), kind, true);
  await deal(repo);
  if (kind === 'description') {
    ai.describeSoon('d1', [record.docId]);
    await ai.described('d1');
  } else {
    val(await ai.firstPass('d1'));
    await ai.settled();
  }
  expect(calls).toHaveLength(2);
  expect(calls[1].files[0].text).toMatch(/^4600:/m);
});

it.each(['description', 'search'] as const)('bounds a large workbook on a %s read', async (kind) => {
  const { ai, repo, calls } = unprojectedWorkbook(financialWorkbook(), kind);
  await deal(repo);
  if (kind === 'description') {
    ai.describeSoon('d1', [record.docId]);
    await ai.described('d1');
  } else {
    val(await ai.answer(ask('Find the model.')));
  }
  expect(calls.length).toBeGreaterThan(0);
  const text = calls[0].files[0].text;
  expect(text.length).toBeLessThan(30_000);
  expect(text).toContain('Sheet "Schedule 1" (rows 1–666, columns 1–3)');
  expect(text).not.toMatch(/^667:/m);
  if (kind === 'description') {
    expect(calls[0].prompt).toContain(JSON.stringify(request('Schedule 20', 2, 5000)));
  } else {
    expect(text.split('\nRectangles not shown:\n')[1]?.split('\n')).toHaveLength(20);
  }
});

it.each(['inline', 'OpenAI', 'Claude'])('sends the outline and first page through %s uploads', async (route) => {
  const sheets = financialWorkbook();
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const file = { name: 'Model.xlsx', bytes: modelWorkbookFixture(sheets) };
  const read = async () => {
    if (route === 'inline') {
      const service = inlineDocuments(convert);
      return service.parts([await service.upload(file)], ({ data }) => data)[0];
    }
    if (route === 'OpenAI') {
      const api = fakeServer();
      const models = { fast: 'small', standard: 'medium', thorough: 'large' };
      const service = openAiService({
        base: 'https://models.example/v1/', key: 'test', fetch: api.fetch, convert, models,
      });
      return api.files.get(await service.upload(file))?.text;
    }
    const api = fakeApi();
    return api.files.get(await claudeTestService(api, { convert }).upload(file))?.text;
  };
  const text = await read();
  expect(text).toContain('Workbook outline');
  expect(text).toContain('"Schedule 20": 5000 rows x 3 columns');
  expect(text).toContain('Sheet "Schedule 1" (rows 1–666, columns 1–3)');
  expect(text).not.toMatch(/^667:/m);
});

it('sends a whole unprojected workbook at exactly 2,000 cells', async () => {
  const grid = Array.from({ length: 2000 }, (_, index) => [`Balance ${index + 1}`]);
  const { ai, repo, calls } = unprojectedWorkbook([{ name: 'Cash', grid }], 'description');
  await deal(repo);
  ai.describeSoon('d1', [record.docId]);
  await ai.described('d1');
  expect(calls[0].files[0].text).toBe([
    'Workbook outline', '"Cash": 2000 rows x 1 columns, 0 comments; first row: Balance 1', '', 'Sheet "Cash"',
    ...grid.map(([value], index) => `${index + 1}: ${value}`),
  ].join('\n'));
});

it.each([1999, 2000])('sends the original whole-workbook text at %i cells', async (size) => {
  const sheets = [{ name: 'Cash', grid: Array.from({ length: size }, (_, row) => [`Cash ${row + 1}`]) }];
  const { run, calls } = workbookDraft(sheets);
  await run('Cash');
  expect(calls[0].files[0].text).toBe(
    ['Workbook outline', `"Cash": ${size} rows x 1 columns, 0 comments; first row: Cash 1`, '', 'Sheet "Cash"',
      ...sheets[0].grid.map(([text], row) => `${row + 1}: ${text}`)].join('\n'),
  );
});

it.each([2000, 2001])('invites named ranges only when workbook ranges are unshown (%i cells)', async (size) => {
  const sheets = [{ name: 'Inputs', grid: Array.from({ length: size }, () => ['Value']) }];
  const { run, calls } = workbookDraft(sheets);
  await run('Value');
  const prompt = calls[0].prompt;
  expect(prompt.includes('Rectangles not shown')).toBe(size > 2000);
  expect(prompt.includes('add "ranges"')).toBe(size > 2000);
});

it.each([5, 4600, 4700])('fits a revision citation to row %i only if it was sent', async (row) => {
  const sheets = financialWorkbook();
  const { run, calls } = workbookDraft(sheets, {
    answer: (round) => ({
      status: 'found',
      text: [[{ sentence: 'Revised answer.', cites: [1] }]],
      sources: [{ doc: record.docId, sheet: 'Schedule 1', cell: `A${row}`, quote: sheets[0].grid[row - 1][0] }],
      ranges: round === 1 ? [request('Schedule 1', 4600, 4600)] : [],
    }),
  });
  const draft = await run('Read the schedule');
  expect(calls).toHaveLength(row === 4700 ? 4 : 2);
  expect(calls[1].files[0].text).toMatch(/^4600:/m);
  expect(calls[1].files[0].text).not.toMatch(/^(5|4700):/m);
  if (row === 4700) {
    expect(draft).toMatchObject({ status: 'none', sources: [] });
  } else {
    expect(draft.sources).toMatchObject([{ docId: record.docId, loc: `Schedule 1!A${row}` }]);
  }
});

it('reports why a workbook projection could not be prepared', async () => {
  const reason = 'The worksheet could not be decoded';
  const { draft, calls } = workbookDraft([{ name: 'Inputs', grid: [['Value']] }], {
    prepareWorkbook: async () => fail({ kind: 'failed', message: reason }),
  });
  await expect(draft('Value')).resolves.toEqual(expect.objectContaining({
    ok: false, error: expect.objectContaining({ cause: expect.stringContaining(reason) }),
  }));
  expect(calls).toHaveLength(0);
});

it.each([false, true])('verifies findings with a range revision when requested: %s', async (revise) => {
  await checkWorkbookRanges('verify', revise);
});

it.each([false, true])('checks checklist rows with a range revision when requested: %s', async (revise) => {
  await checkWorkbookRanges('check', revise);
});

async function checkWorkbookRanges(kind: 'verify' | 'check', revise: boolean) {
  const sheets = [{ name: 'Sheet1', grid: Array.from({ length: 2001 }, () => ['Value']) }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const uploads: string[] = [];
  const calls: Call[] = [];
  const agent = agentReads(records, kind === 'check' ? () => 'finding' : undefined);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    const verification = call.prompt.includes('does it still stand as written?');
    const items = itemsIn(call);
    if (!verification && !items.length) return '{}';
    calls.push(call);
    const ranges = revise && calls.length === 1 ? [request('Sheet1', 2001, 2001, 1, 1)] : undefined;
    if (verification) return JSON.stringify({ stands: ranges ? undefined : true, ranges });
    const selected = revise ? items.slice(calls.length - 1, calls.length) : items;
    const cell = ['A1', 'A2001'][calls.length - 1];
    const where = [{ doc: record.docId, sheet: 'Sheet1', cell, quote: 'Value' }];
    return JSON.stringify({ items: selected.map(({ tag }) => ({ id: tag, result: 'ok', where })), ranges });
  });
  const upload = svc.upload.bind(svc);
  const service = Object.assign(svc, {
    prepareWorkbook: directWorkbookReader(convert),
    async upload(file: Parameters<typeof upload>[0]) {
      uploads.push(file.name);
      return upload(file);
    },
  });
  const { ai, repo } = setup(() => ({}), records, {
    pageText: async () => 'Value',
    checklist: () => ({
      broad: kind === 'check' ? [
        { id: 'c1', text: 'Check the signed notice' }, { id: 'c2', text: 'Check the consent' },
      ] : [],
      product: [], sector: [],
    }),
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(record.docId)
      ? [{ docId: record.docId, name: record.name, read: () => bytes }] : [],
  });
  await deal(repo);
  if (kind === 'verify') await finding(repo, 'f_verify', 'Value', {
    sources: [{ doc: record.name, docId: record.docId, loc: 'Sheet1!A1' }],
  });
  if (kind === 'check') {
    val(await ai.firstPass('d1'));
    expect(val(await ai.checklist('d1')).map(({ result }) => result)).toEqual(['satisfied', 'satisfied']);
  } else val(await ai.checkAll({ dealId: 'd1', deep: true }));
  expect(calls[0].files[0].text).toContain('Workbook outline');
  expect(calls).toHaveLength(revise ? 2 : 1);
  if (revise) {
    expect(calls[0].prompt).toContain(JSON.stringify(request('Sheet1', 2001, 2001, 1, 1)));
    expect(calls[1].files[0].text).toMatch(/^2001:/m);
    expect(calls[1].prompt).toContain('Earlier answer:');
  }
  expect(uploads.every((name) => /\.xlsx\.txt$/.test(name))).toBe(true);
}

it('keeps the North workbook serialization and CSV bytes', async () => {
  const sheets = financialWorkbook();
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const workbook = await storable({ name: record.name, bytes: modelWorkbookFixture(sheets) }, convert);
  const expected = sheets.map(({ name, grid }) => `Sheet "${name}"\n${grid.map((row) => row.join('\t')).join('\n')}`);
  expect(Buffer.from(workbook.bytes).equals(Buffer.from(expected.join('\n\n')))).toBe(true);

  const bytes = new TextEncoder().encode('\uFEFF"Balance",100\r\n"Escrow",25\r\n');
  const file = { name: 'Cash.csv', bytes };
  expect((await storable(file, convert)).bytes).toEqual(bytes);
  expect((await storable(file, convert, true)).bytes).toEqual(bytes);
});

