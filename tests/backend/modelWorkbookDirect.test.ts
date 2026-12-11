import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Mem } from '../adapters/memRepo';
import { directWorkbookReader, storable } from '../../src/backend/modelDocuments';
import { StandInService } from '../../src/backend/service';
import { searchMemo } from '../../src/backend/searchMemo';
import { countWords } from '../../src/backend/wordIndex';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { fail } from '../../src/domain/result';
import { cellPlace, type Sheet } from '../../src/domain/sheets';
import { ask, deal, doc, finding, isFirstTurn, isTurn, searchFor, setup, val, type Call } from './aiKit';
import { agentReads, isAgentAsk } from './reviewKit';
import { financialWorkbook, workbookRecallFixture } from './fixtures/financialWorkbook';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

const record = doc(1, 'Model.xlsx', { summary: 'A workbook' });
const records = { d1: [record] };

type DraftOptions = {
  withComment?: boolean;
  need?: string;
  answer?: (round: number) => object;
  prepareWorkbook?: ReturnType<typeof directWorkbookReader>;
};

function workbookDraft(sheets: Sheet[], options: DraftOptions = {}) {
  const { withComment = false, need, answer, prepareWorkbook } = options;
  const bytes = modelWorkbookFixture(sheets, withComment);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const calls: Call[] = [];
  const agent = agentReads(records);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    if (!call.prompt.includes('Draft a response to this question')) return '{}';
    calls.push(call);
    return JSON.stringify({
      status: 'none', ...answer?.(calls.length), need: calls.length === 1 && need ? [need] : [],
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
  return { calls, draft, run: async (questionText: string) => val(await draft(questionText)) };
}

type Range = { sheet: string; rows: { first: number; last: number }; columns: { first: number; last: number } };
function ranges(call: Call, earlier: Range[] = []): Range[] {
  const shown = [...call.files[0].text.matchAll(/^Sheet "(.*)" \(rows (\d+)–(\d+), columns (\d+)–(\d+)\)$/gm)]
    .map(([, sheet, firstRow, lastRow, firstColumn, lastColumn]) => ({
      sheet, rows: { first: Number(firstRow), last: Number(lastRow) },
      columns: { first: Number(firstColumn), last: Number(lastColumn) },
    }));
  const cells = shown.reduce((count, { rows, columns }) =>
    count + (rows.last - rows.first + 1) * (columns.last - columns.first + 1), 0);
  expect(cells).toBeLessThanOrEqual(2000);
  const pending = call.prompt.split('\n').filter((line) => line.startsWith('{"docs":')).map((line) => JSON.parse(line));
  expect(pending.length).toBeGreaterThan(0);
  for (const { docs } of pending) expect(docs).toEqual([record.docId]);
  for (let sheet = 1; sheet <= 20; sheet++) {
    const parts = [...earlier, ...shown, ...pending].filter((part) => part.sheet === `Schedule ${sheet}`)
      .sort((a, b) => a.rows.first - b.rows.first);
    let next = 1;
    for (const { rows, columns } of parts) {
      expect(rows.first).toBe(next);
      expect(columns).toEqual({ first: 1, last: 3 });
      next = rows.last + 1;
    }
    expect(next).toBe(5001);
  }
  return shown;
}

it('projects late matching rows, neighbors, and exact remaining rectangles at deal scale', async () => {
  const sheets = financialWorkbook();
  sheets[19].grid[4599][0] = 'Mezzanine coupon';
  const { run, calls } = workbookDraft(sheets);
  await run('Mezzanine coupon');
  const [call] = calls;
  expect(call.files[0].text.length).toBeLessThan(20_000);
  expect(call.files[0].text).toContain('4600: Mezzanine coupon\t109599\tBudget');
  expect(ranges(call)).toEqual([{
    sheet: 'Schedule 20', rows: { first: 4599, last: 4601 }, columns: { first: 1, last: 3 },
  }]);
});

it('ranks a comment-only match and uses need to send different rows of the same workbook', async () => {
  const sheets = financialWorkbook();
  sheets[19].grid[4799][0] = 'Convertible debenture';
  const { run, calls } = workbookDraft(sheets, { withComment: true, need: 'Convertible debenture' });
  await run('Legacy1');
  expect(calls).toHaveLength(2);
  expect(calls[0].prompt).toContain('rows of a workbook are needed');
  expect(calls[0].files[0].text).toContain('Schedule 20!C4999 by Reviewer & Co: Legacy1 & first\tnext\nline');
  const first = ranges(calls[0]);
  expect(first[0].rows).toEqual({ first: 4998, last: 5000 });
  expect(ranges(calls[1], first)).toEqual([{
    sheet: 'Schedule 20', rows: { first: 4799, last: 4801 }, columns: { first: 1, last: 3 },
  }]);
  expect(calls[1].files[0].text).toContain('4800: Convertible debenture');
  expect(calls[1].files[0].text).not.toMatch(/^499[89]:|^5000:/m);
  expect(calls[1].files[0].id).not.toBe(calls[0].files[0].id);
  expect(calls[1].prompt).toContain('"rows":{"first":4802,"last":4997}');
});

it('uses the existing first page when there is no row match', async () => {
  const { run, calls } = workbookDraft(financialWorkbook());
  await run('Zirconium');
  expect(ranges(calls[0])).toEqual([{
    sheet: 'Schedule 1', rows: { first: 1, last: 666 }, columns: { first: 1, last: 3 },
  }]);
});

it('pages the first range that fits when no workbook rows match', async () => {
  const sheets = [
    { name: 'Wide', grid: [Array.from({ length: 2001 }, () => 'Value')] },
    { name: 'Narrow', grid: [['Amount']] },
  ];
  const { run, calls } = workbookDraft(sheets);
  await run('Zirconium');
  expect(calls[0].files[0].text).toContain('Sheet "Narrow" (rows 1–1, columns 1–1)\n1: Amount');
  const wide = { docs: [record.docId], sheet: 'Wide', rows: { first: 1, last: 1 },
    columns: { first: 1, last: 2001 } };
  expect(calls[0].prompt.split('\n').filter((line) => line.startsWith('{"docs":'))).toEqual([JSON.stringify(wide)]);
});

function unprojectedWorkbook(sheets: Sheet[], kind: 'description' | 'report' | 'search') {
  const rec = kind === 'description' ? { ...record, summary: undefined } : record;
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const calls: Call[] = [];
  const svc = new StandInService((call) => {
    if (isTurn(call)) {
      return JSON.stringify(isFirstTurn(call) ? searchFor('Model') : { text: 'Read.', sources: [] });
    }
    if (call.files.length) calls.push(call);
    return kind === 'description' ? '{"summary":"A workbook","keywords":[]}' : '{"text":"Read.","sources":[]}';
  });
  svc.reports = (call) => {
    if (!call.files.length) return JSON.stringify({ reports: [rec.docId], unsure: [] });
    calls.push(call);
    return '{"advisor":"Independent engineer","issues":[]}';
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
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(rec.docId)
      ? [{ docId: rec.docId, name: rec.name, read: () => bytes }] : [],
  });
  return { ai, repo, calls };
}

it.each(['description', 'report', 'search'] as const)('bounds a large workbook on a %s read', async (kind) => {
  const { ai, repo, calls } = unprojectedWorkbook(financialWorkbook(), kind);
  await deal(repo);
  if (kind === 'description') {
    ai.describeSoon('d1', [record.docId]);
    await ai.described('d1');
  } else if (kind === 'report') {
    val(await ai.firstPass('d1'));
    await ai.settled();
  } else {
    val(await ai.answer(ask('Find the model.')));
  }
  expect(calls.length).toBeGreaterThan(0);
  const text = calls[0].files[0].text;
  expect(text.length).toBeLessThan(30_000);
  expect(text).toContain('Sheet "Schedule 1" (rows 1–666, columns 1–3)');
  expect(text).not.toMatch(/^667:/m);
  const ranges = Array.from({ length: 20 }, (_, index) => JSON.stringify({
    sheet: `Schedule ${index + 1}`, rows: { first: index === 0 ? 667 : 1, last: 5000 },
    columns: { first: 1, last: 3 },
  }));
  expect(text.split('\nRectangles not shown:\n')[1]?.split('\n')).toEqual(ranges);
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

it('expands an existing document-search synonym in a row query', async () => {
  const sheets = financialWorkbook();
  sheets[19].grid[4499][0] = 'Commercial operation date';
  const { run, calls } = workbookDraft(sheets);
  await run('COD');
  expect(calls[0].files[0].text).toContain('4500: Commercial operation date');
  expect(ranges(calls[0]).some(({ sheet, rows }) =>
    sheet === 'Schedule 20' && rows.first <= 4500 && rows.last >= 4500)).toBe(true);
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

it.each([2000, 2001])('invites alternate row labels only when workbook ranges are unshown (%i cells)', async (size) => {
  const sheets = [{ name: 'Inputs', grid: Array.from({ length: size }, () => ['Value']) }];
  const { run, calls } = workbookDraft(sheets);
  await run('Value');
  const prompt = calls[0].prompt;
  expect(prompt.includes('Rectangles not shown')).toBe(size > 2000);
  expect(/add to "need" the sheet and (?:the )?words or other wordings/.test(prompt)).toBe(size > 2000);
});

it.each([2100, 2200, 2300])('fits a second-round citation to row %i only if it was sent', async (row) => {
  const grid = Array.from({ length: 2300 }, () => ['Entry']);
  grid[2099] = ['Initial match'];
  grid[2199] = ['Unshown entry'];
  grid[2299] = ['Followup match'];
  const { run, calls } = workbookDraft([{ name: 'Inputs', grid }], {
    need: 'Followup',
    answer: (round) => {
      const cited = round === 1 ? 2100 : row;
      return {
        status: 'found',
        text: round === 1 ? 'Initial answer. [^1]' : 'Revised answer. [^1]',
        sources: [{ doc: record.docId, sheet: 'Inputs', cell: `A${cited}`, quote: grid[cited - 1][0] }],
      };
    },
  });
  const draft = await run('Initial');
  expect(calls[0].files[0].text).toContain('2100: Initial match');
  expect(calls[1].files[0].text).toContain('2300: Followup match');
  expect(calls[1].files[0].text).not.toMatch(/^(2100|2200):/m);
  if (row === 2200) {
    expect(draft).toMatchObject({ status: 'none', sources: [] });
  } else {
    expect(draft.sources).toMatchObject([{ docId: record.docId, loc: `Inputs!A${row}` }]);
    expect(draft.text).toContain('Revised answer.');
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

it('verifies findings using projected workbook uploads only', async () => {
  const sheets = [{ name: 'Inputs', grid: Array.from({ length: 2001 }, () => ['Value']) }];
  const bytes = modelWorkbookFixture(sheets);
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const uploads: string[] = [];
  const calls: Call[] = [];
  const agent = agentReads(records);
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(agent(call));
    if (call.prompt.includes('does it still stand as written?')) calls.push(call);
    return '{"stands":true}';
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
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async (_dealId, ids) => ids.includes(record.docId)
      ? [{ docId: record.docId, name: record.name, read: () => bytes }] : [],
  });
  await deal(repo);
  await finding(repo, 'f_verify', 'Value', {
    sources: [{ doc: record.name, docId: record.docId, loc: 'Inputs!A1' }],
  });
  val(await ai.checkAll({ dealId: 'd1', deep: true }));
  expect(calls[0].files[0].text).toContain('Workbook outline');
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatch(/\.xlsx\.txt$/);
});

it('keeps the North workbook serialization and CSV bytes', async () => {
  const sheets = [{ name: 'Cash', grid: [['Balance', '100'], ['Escrow', '25']] }];
  const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
  const workbook = await storable({ name: record.name, bytes: modelWorkbookFixture(sheets) }, convert);
  expect(workbook.bytes).toEqual(new TextEncoder().encode('Sheet "Cash"\nBalance\t100\nEscrow\t25'));

  const bytes = new TextEncoder().encode('\uFEFF"Balance",100\r\n"Escrow",25\r\n');
  const file = { name: 'Cash.csv', bytes };
  expect((await storable(file, convert)).bytes).toEqual(bytes);
  expect((await storable(file, convert, true)).bytes).toEqual(bytes);
});

const measureRecall = it.runIf(process.env.PUNCHLIST_WORKBOOK_RECALL === '1');
measureRecall('measures the 30-question workbook recall fixture', async () => {
  const { sheets, questions } = workbookRecallFixture();
  const { run, calls } = workbookDraft(sheets);
  const search = searchMemo();
  search.shortNamesFor('d1', () => [record], ({ name }) => name);
  const groups = new Map<string, number>();
  const misses: string[] = [];
  for (const target of questions) {
    const query = search.words(target.question, 'd1');
    const sheet = sheets.find(({ name }) => name === target.sheet)!;
    const row = countWords(sheet.grid[target.row - 1].join(' '));
    if (target.group === 'paraphrase') expect([...query].filter((word) => row.counts.has(word))).toEqual([]);
    await run(target.question);
    const file = calls.at(-1)!.files[0];
    const hit = file.text.includes(`\n${target.row}: ${target.label}\t${target.value}\t`);
    groups.set(target.group, (groups.get(target.group) ?? 0) + Number(hit));
    if (!hit) {
      const reason = target.group === 'paraphrase'
        ? 'The query shares no search terms with the target row after expansion.'
        : 'The target row did not reach the selection within the cell budget.';
      const location = `${target.sheet}, row ${target.row}, "${target.label}"`;
      misses.push(`- "${target.question}" → ${location}. ${reason}`);
    }
  }
  expect(calls).toHaveLength(30);
  const total = questions.length - misses.length;
  const report = [
    '# Workbook row recall', '',
    'One-shot draft attachments at the 2,000-cell budget. The fixture has 20 sheets of 5,000 rows each.',
    'This measures the initial attachment using document-search terms and synonyms with BM25.', '',
    '| Question wording | Targets sent |', '| --- | ---: |',
    ...[...groups].map(([group, hits]) => `| ${group} | ${hits}/10 |`),
    `| Total | ${total}/30 |`, '', '## Misses', '', ...misses, '',
  ];
  mkdirSync('.codex-out', { recursive: true });
  writeFileSync('.codex-out/recall.md', report.join('\n'));
}, 60_000);
