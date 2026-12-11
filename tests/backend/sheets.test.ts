// Spreadsheets read and written through LibreOffice, the one tool the app uses for every spreadsheet format.
import { scaleQuestionText } from '../fixtures/qaScale';
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { runSyncOutput } from '../processChild';
import { libreOfficeConverter } from '../../src/backend/convert';
import { exportDocument, spreadsheetDocument, parseCsv, sheetPart, tableFrom } from '../../src/domain/sheets';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { questionsSheet, prepareImport, suggestMapping } from '../../src/domain/importExport';
import { Question } from '../../src/domain/model';
import { hasOffice as has, soffice } from './officePrerequisites';
import { cachedWorkbook } from './workbookCache';
import { processTimeout } from '../deadlines';

// a LibreOffice settings folder of its own, so test runs side by side never share one
const lo = libreOfficeConverter({ soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-sheets-test-lo-')) });
// related cases share each workbook's conversion
const workbook = cachedWorkbook(lo);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-sheets-test-'));
/** an .xlsx written the way the app writes an export, then turned into `ext` by LibreOffice as a person's own file would be */
async function fileOf(ext: string, sheets: [string, (string | number)[][]][]): Promise<string> {
  const dir = tmp();
  const x = path.join(dir, 'book.xlsx');
  fs.writeFileSync(x, await workbook(spreadsheetDocument(sheets.map(([name, rows]) => ({ name, rows })))));
  if (ext === 'xlsx') return x;
  const args = [`-env:UserInstallation=file://${dir}/p`, '--headless', '--convert-to', ext, '--outdir', dir, x];
  runSyncOutput(soffice, args, { timeout: processTimeout, stdio: 'ignore' });
  return path.join(dir, `book.${ext}`);
}

/**
 * An .xlsx written by hand, as another program might write it: `rows` are the cells' XML (inside <row>), and cell style 1 is
 * a date with a time (number format 22), style 2 a date (14), style 3 a number with two decimals (2), style 4 a
 * percentage (9). LibreOffice is not used to write it, since it would save a result for every formula. It says Excel
 * wrote it, as files from Excel and openpyxl do: LibreOffice trusts the saved results of such a file rather than
 * working every formula out again.
 */
function handMadeXlsx(rows: string[]): string {
  const dir = tmp(); const put = (name: string, xml: string) => { fs.mkdirSync(path.dirname(path.join(dir, 'x', name)), { recursive: true }); fs.writeFileSync(path.join(dir, 'x', name), `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`); };
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'; const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  put('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>');
  put('docProps/app.xml', '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>');
  put('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="${rel}/extended-properties" Target="docProps/app.xml"/></Relationships>`);
  put('xl/workbook.xml', `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Log" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  put('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`);
  const xf = (id: number) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`;
  const font = '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>';
  put('xl/styles.xml', `<styleSheet xmlns="${main}">${font}`
    + '<fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + `${xf(22)}${xf(14)}${xf(2)}${xf(9)}</cellXfs></styleSheet>`);
  put('xl/worksheets/sheet1.xml', `<worksheet xmlns="${main}"><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r}</row>`).join('')}</sheetData></worksheet>`);
  runSyncOutput('zip', ['-q', '-r', path.join(dir, 'book.xlsx'), '.'], {
    timeout: processTimeout, cwd: path.join(dir, 'x'),
  });
  return path.join(dir, 'book.xlsx');
}
const text = (ref: string, t: string) => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;

describe('CSV', () => {
  it('reads a long CRLF log including quoted commas, escaped quotes, multiline cells and blanks', () => {
    const rows = Array.from({ length: 2376 }, (_, index) => [
      String(index + 1),
      `"${scaleQuestionText(index)}", as filed?`,
      index % 173 === 3 || index === 2375 ? 'Accepted\r\nSee the signed inspection record.' : '',
      index % 6 === 0 ? 'Technical' : '',
    ]);
    const header = ['No.', 'Question', 'Response', 'Workstream'];
    const csv = [header, ...rows].map(([number, question, response, workstream]) =>
      [number, `"${question.replaceAll('"', '""')}"`, `"${response}"`, workstream].join(',')).join('\r\n');
    expect(parseCsv(`${csv}\r\n`, undefined, { preserveLineBreaks: true })).toEqual([header, ...rows]);
    const normalized = rows.map(([number, question, response, workstream]) =>
      [number, question, response.replaceAll('\r\n', '\n'), workstream]);
    expect(parseCsv(`${csv}\r\n`)).toEqual([header, ...normalized]);
  });
});

describe.skipIf(!has)('spreadsheets through LibreOffice', () => {
  const two: [string, (string | number)[][]][] = [['Zeta notes', [['Note'], ['First']]], ['Q&A log', [['No.', 'Question', 'Received'], [1, 'Line one\nline two, with a comma', '11/02/2026'], [2, 'Second?', '']]]];

  for (const ext of ['xlsx', 'xls', 'ods', 'xlsm']) it(`reads every sheet of a .${ext}, in order, and picks the one with questions`, async () => {
    const f = await fileOf(ext, two); const all = await lo.sheets!(f);
    expect(all.map((s) => s.name)).toEqual(['Zeta notes', 'Q&A log']);
    const t = tableFrom(all)!;
    expect(t.sheet).toBe('Q&A log'); expect(t.columns).toEqual(['No.', 'Question', 'Received']);
    expect(t.rows[0]).toEqual(['1', 'Line one\nline two, with a comma', '11/02/2026']); expect(t.lines).toEqual([2, 3]);
  }, processTimeout);

  it('reads a .xlsb (LibreOffice reads the format but can\'t write it, so the file is kept with the tests)', async () => {
    const t = tableFrom(await lo.sheets!(path.join(__dirname, '../fixtures/two-sheets.xlsb')))!;
    expect(t.sheets).toEqual(['Notes', 'Q&A log']); expect(t.sheet).toBe('Q&A log'); expect(t.rows).toEqual([['1', 'Line one\nline two, with a comma']]);
  }, processTimeout);

  it('reads dates from Excel files in either date system (1900 and 1904) as the same day', async () => {
    const codec = libreOfficeSheets(lo);
    for (const f of ['excel-1900.xlsx', 'excel-1904.xlsx']) {
      const r = await codec.read(new Uint8Array(fs.readFileSync(path.join(__dirname, '../fixtures', f))), f);
      expect(r.ok && r.value.columns).toEqual(['Question', 'Received', 'Date']);
      // the fixture's third heading is a bare "Date", which only the model or the person places
      const p = r.ok ? prepareImport(r.value.rows, { ...suggestMapping(r.value.columns), responded: 2 }) : null;
      expect(p?.rows[0]).toMatchObject({ text: 'Q epoch test', received: '2026-11-01', responded: '2026-11-02' });
    }
  }, processTimeout);

  it('reads a number cell as the file shows it, so a formatted value is not turned into its stored one', async () => {
    const f = handMadeXlsx([
      text('A1', 'Question') + text('B1', 'Response'),
      text('A2', 'Amount') + '<c r="B2" s="3"><v>1234.5</v></c>',
      text('A3', 'Share') + '<c r="B3" s="4"><v>0.15</v></c>',
      text('A4', 'Sent') + '<c r="B4" s="2"><v>46340</v></c>',
    ]);
    const bytes = new Uint8Array(fs.readFileSync(f));
    const r = await libreOfficeSheets(lo).read(bytes, 'book.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    // a real date cell stays YYYY-MM-DD
    expect(r.value.rows.map((row) => row[1])).toEqual(['1234.50', '15%', '2026-11-14']);
  }, processTimeout);
  it('reads a date-and-time cell as its date', async () => {
    const f = handMadeXlsx([text('A1', 'Question') + text('B1', 'Received'), text('A2', 'Timed') + '<c r="B2" s="1"><v>46340.5</v></c>']);
    const r = await libreOfficeSheets(lo).read(new Uint8Array(fs.readFileSync(f)), 'book.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns));
    expect(p.badDates).toBe(0); expect(p.rows[0]).toMatchObject({ text: 'Timed', received: '2026-11-14' });
  }, processTimeout);

  it('a date typed as text goes through the import\'s context checks; a real date cell is never in doubt', async () => {
    // February 11 and November 2 both fit above a real November 2 cell.
    const f = handMadeXlsx([
      text('A1', 'Question') + text('B1', 'Received'),
      text('A2', 'Typed') + text('B2', '02/11/2026'),
      text('A3', 'Cell') + '<c r="B3" s="2"><v>46328</v></c>',
    ]);
    const r = await libreOfficeSheets(lo).read(new Uint8Array(fs.readFileSync(f)), 'book.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.rows.map((x) => x[1])).toEqual(['02/11/2026', '2026-11-02']);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns), undefined, { today: '2026-11-15' });
    expect(p.badDates).toBe(1);
    expect(p.rows.map((x) => x.received)).toEqual(['', '2026-11-02']);
    expect(p.unread).toEqual(['Row 2 Received: 02/11/2026']);
    // with nothing to settle it, a typed date is left blank and listed, not read month first
    const g = handMadeXlsx([text('A1', 'Question') + text('B1', 'Received'), text('A2', 'Alone') + text('B2', '02/03/2026')]);
    const q = await libreOfficeSheets(lo).read(new Uint8Array(fs.readFileSync(g)), 'book.xlsx');
    if (!q.ok) throw chained(q.error.message, q.error);
    const pq = prepareImport(q.value.rows, suggestMapping(q.value.columns), undefined, { today: '2026-11-15' });
    expect(pq.rows[0].received).toBe(''); expect(pq.unread).toEqual(['Row 2 Received: 02/03/2026']);
  }, processTimeout);

  it('a formula cell with no saved result reads as its value, so its row is not left out (LibreOffice works it out on load)', async () => {
    const f = handMadeXlsx([text('A1', 'Number') + text('B1', 'Question') + text('C1', 'Received'), '<c r="A2"><v>1</v></c><c r="B2" t="str"><f>"What is "&amp;"the DSCR?"</f></c><c r="C2" s="2"><f>DATE(2026,11,2)</f></c>', '<c r="A3"><v>2</v></c><c r="B3"><f>CONCATENATE("No ","type")</f></c>', '<c r="A4"><v>3</v></c><c r="B4" t="str"><f>"Empty "&amp;"result"</f><v></v></c>']);
    const r = await libreOfficeSheets(lo).read(new Uint8Array(fs.readFileSync(f)), 'book.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns));
    expect(p.skipped).toBe(0); expect(p.rows.map((x) => [x.n, x.text, x.received])).toEqual([[1, 'What is the DSCR?', '2026-11-02'], [2, 'No type', ''], [3, 'Empty result', '']]);
  }, processTimeout);

  // only a date-formatted cell is a date
  it('a bare number in a date column is not read as a date but counted as not read and reported', async () => {
    const f = handMadeXlsx([text('A1', 'Question') + text('B1', 'Received'), `${text('A2', 'Serial')}<c r="B2"><v>46340</v></c>`]);
    const r = await libreOfficeSheets(lo).read(new Uint8Array(fs.readFileSync(f)), 'book.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.rows[0]).toEqual(['Serial', '46340']);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns)); expect(p.badDates).toBe(1); expect(p.rows[0].received).toBe('');
  }, processTimeout);

  it('a Q&A log the app exports reads back the same: numbers, dates, line breaks, unicode', async () => {
    const codec = libreOfficeSheets(lo); const at = '2026-11-09T10:00:00.000Z';
    const q = Question.parse({ id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZZ', dealId: 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ', rev: 1, createdAt: at, updatedAt: at, n: 37, text: 'Café façade — naïve £50 €100 中文 😀 & <b>x</b>\nSecond line', askedBy: 'Lender', received: '2026-11-01', workstream: 'Legal', priority: 'High', response: 'Yes.', respondedBy: 'Sponsor', responded: '2026-11-02', status: 'answered' });
    const file = await codec.write('Q&A log', questionsSheet([q]));
    if (!file.ok) throw chained(file.error.message, file.error);
    expect(file.value.ext).toBe('xlsx');
    const r = await codec.read(file.value.bytes, 'log.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns));
    expect(p.badDates).toBe(0); expect(p.rows[0]).toMatchObject({ n: 37, text: q.text, received: '2026-11-01', responded: '2026-11-02', status: 'answered', priority: 'High' });
  }, processTimeout);

  it('an export keeps leading spaces, trailing line breaks and a question of only spaces through LibreOffice', async () => {
    const codec = libreOfficeSheets(lo); const at = '2026-11-09T10:00:00.000Z';
    const q = (n: number, text: string, response = '') => Question.parse({ id: `q_01HZZZZZZZZZZZZZZZZZZZZZ${n}0`, dealId: 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ', rev: 1, createdAt: at, updatedAt: at, n, text, response });
    const questions = [
      q(1, '  Indented, with  two spaces', 'Yes.\n'), q(2, '   '),
      q(3, 'Ends in a blank line\n\n', '\nStarts on a new line'),
    ];
    const file = await codec.write('Q&A log', questionsSheet(questions));
    if (!file.ok) throw chained(file.error.message, file.error);
    const r = await codec.read(file.value.bytes, 'log.xlsx');
    if (!r.ok) throw chained(r.error.message, r.error);
    const p = prepareImport(r.value.rows, suggestMapping(r.value.columns));
    expect(p.skipped).toBe(0);
    expect(p.rows.map((x) => [x.n, x.text, x.response])).toEqual([[1, '  Indented, with  two spaces', 'Yes.\n'], [2, '   ', ''], [3, 'Ends in a blank line\n\n', '\nStarts on a new line']]);
  }, processTimeout);

  it('a line break stored as CR LF or CR goes out as one line break, not two', async () => {
    const codec = libreOfficeSheets(lo);
    const file = await codec.write('Q&A log', [['Question', 'Response'], ['One\r\ntwo', 'Three\rfour\r\n']]);
    if (!file.ok) throw chained(file.error.message, file.error);
    const r = await codec.read(file.value.bytes, 'log.xlsx'); expect(r.ok && r.value.rows[0]).toEqual(['One\ntwo', 'Three\nfour\n']);
  }, processTimeout);

  it('a text as long as one Excel cell holds (32,767 characters) goes out and comes back whole', async () => {
    const codec = libreOfficeSheets(lo); const full = Array.from({ length: 900 }, (_, i) => `Clause ${i}: the lender may sweep cash.\n`).join('').slice(0, 32767);
    const file = await codec.write('Q&A log', [['Question', 'Response'], ['Long one', full]]);
    if (!file.ok) throw chained(file.error.message, file.error);
    const r = await codec.read(file.value.bytes, 'log.xlsx'); expect(r.ok && r.value.rows[0][1]).toBe(full);
  }, processTimeout);

  it('a file that is not a spreadsheet is refused with a reason', async () => {
    const r = await libreOfficeSheets(lo).read(new Uint8Array([1, 2, 3, 4]), 'x.xlsx'); expect(!r.ok && r.error.message).toBe('That file could not be read as a spreadsheet');
  });

  it('keeps cells where they are, so a citation like B3 points at the same cell', async () => {
    const f = await fileOf('xlsx', [['Model', [['', '', ''], ['', 'Title', ''], ['', 'CFADS', 41.2]]]]);
    const part = sheetPart(await lo.sheets!(f, true), 'Model!C3');
    expect(part?.cell).toBe('C3');
    expect(part?.rows.find((r) => r.r === 3)?.cells.slice(0, 3)).toEqual(['', 'CFADS', '41.2']);
  }, processTimeout);

  it('an export opens with its text whole, the header bold, cells wrapped and each column sized to its text', async () => {
    const long = 'A question long enough that it needs a wide column and wraps inside it. '.repeat(3);
    const bytes = await lo.workbook!(exportDocument('Q&A log', [['No.', 'Question'], [1, long], [2, 'Two\nlines']]));
    const dir = tmp(); const x = path.join(dir, 'e.xlsx'); fs.writeFileSync(x, bytes);
    const back = await lo.sheets!(x);
    expect(back[0].name).toBe('Q&A log'); expect(back[0].grid.slice(0, 3)).toEqual([['No.', 'Question'], ['1', long], ['2', 'Two\nlines']]);
    runSyncOutput('unzip', ['-q', x, '-d', path.join(dir, 'x')], { timeout: processTimeout });
    const sheet = fs.readFileSync(path.join(dir, 'x/xl/worksheets/sheet1.xml'), 'utf8'); const styles = fs.readFileSync(path.join(dir, 'x/xl/styles.xml'), 'utf8');
    const widths = [...sheet.matchAll(/<col [^>]*width="([\d.]+)"/g)].map((m) => +m[1]);
    expect(widths.length).toBeGreaterThanOrEqual(2); expect(widths[1]).toBeGreaterThan(widths[0] * 3);
    expect(styles).toContain('wrapText="true"'); expect(styles).toMatch(/<b val="true"\/>|<b\/>/);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
