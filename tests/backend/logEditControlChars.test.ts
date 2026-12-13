// A response holding a character XML 1.0 cannot carry is written as Excel's own _xHHHH_ code
// and reads back as the value (#1149).
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import { expectOk } from '../expectOk';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { xlsxCells } from '../../src/backend/xlsxReadBack';
import { readZip, partText } from '../../src/backend/zipParts';
import { sha256 } from '../../src/backend/qaLogFolder';
import { zipOf } from './fixtures/zipOf';
import { OFFICE_REL, PACKAGE_REL, SPREADSHEET } from '../../src/backend/ooxmlNames';
import { processTimeout } from '../deadlines';

const SHEET = 'Q&A log';
const book = () => zipOf({
  'xl/workbook.xml': `<workbook xmlns="${SPREADSHEET.transitional}" xmlns:r="${OFFICE_REL.transitional}">
    <sheets><sheet name="Q&amp;A log" sheetId="1" r:id="sheet"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PACKAGE_REL}">
    <Relationship Id="sheet" Type="${OFFICE_REL.transitional}/worksheet" Target="worksheets/sheet1.xml"/>
    </Relationships>`,
  'xl/worksheets/sheet1.xml': `<worksheet xmlns="${SPREADSHEET.transitional}"><sheetData/></worksheet>`,
});

/** a log in a new folder, saved through the app's own save with `value` as the response to question 1 */
async function saveResponse(value: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-ctl-test-'));
  const file = path.join(folder, 'log.xlsx');
  fs.writeFileSync(file, book());
  const saved = await nodeQaLogs({}).save({
    folder, file: 'log.xlsx', sheet: SHEET, stamp: sha256(fs.readFileSync(file)),
    steps: [{ kind: 'cell', row: 1, col: 2, value }],
  });
  const cell = xlsxCells(fs.readFileSync(file), 'xl/worksheets/sheet1.xml', new Set(['C2'])).get('C2');
  const sheetXml = partText(readZip(fs.readFileSync(file)), 'xl/worksheets/sheet1.xml')!;
  return { saved, cell, sheetXml };
}

describe('a response with a control character, saved through the log save', () => {
  it('keeps a manual line break (U+000B) and the save succeeds', async () => {
    const r = await saveResponse('line one\u000bline two');
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe('line one\u000bline two');
  }, processTimeout);
  it('keeps other characters XML cannot carry', async () => {
    const value = 'a\u0001b\u0008c\u000cd\u001fe';
    const r = await saveResponse(value);
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe(value);
  }, processTimeout);
  it('keeps text that looks like an Excel code as typed', async () => {
    const r = await saveResponse('see _x000B_ here');
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe('see _x000B_ here');
  }, processTimeout);
  it('writes each one as its _xHHHH_ code and a literal code as _x005F_', async () => {
    const r = await saveResponse('a\u000bb\u0001c\ufffed _x000B_ plain');
    expect(r.sheetXml).toContain('a_x000B_b_x0001_c_xFFFE_d _x005F_x000B_ plain');
  }, processTimeout);
  it('leaves a tab as it is, writes U+FFFF as a code, and escapes a lower-case literal code', async () => {
    const r = await saveResponse('a\tb\uffffc _x000b_');
    expect(r.cell).toBe('a\tb\uffffc _x000b_');
    expect(r.sheetXml).not.toContain('_x0009_');
    expect(r.sheetXml).toContain('_xFFFF_c _x005F_x000b_');
  }, processTimeout);
  it.each([
    ['a literal code followed by the start of another', '_x000B_x000B_'],
    ['an unfinished code followed by a control character', '_x0041\u000b'],
    ['a literal escape code', 'a _x005F_ b'],
    ['a literal lower-case code', '_x000b_'],
    ['U+FFFE and U+FFFF', 'p\ufffeq\uffffr'],
    ['a tab and a line feed', 'a\tb\nc'],
  ])('reads back as typed: %s', async (_name, value) => {
    const r = await saveResponse(value);
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe(value);
  }, processTimeout);
  it('stores CR and CRLF without changing either', async () => {
    const value = 'a\rb\r\nc _x000D_ _x000d_';
    const r = await saveResponse(value);
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe(value);
    expect(r.sheetXml).toContain('a_x000D_b_x000D_\nc _x005F_x000D_ _x005F_x000d_');
  }, processTimeout);
  it('leaves plain text as it is', async () => {
    const r = await saveResponse('Fabrikam & Co <ok>');
    expect(r.saved).toMatchObject({ ok: true, value: { status: 'written' } });
    expect(r.cell).toBe('Fabrikam & Co <ok>');
    expect(r.sheetXml).toContain('Fabrikam &amp; Co &lt;ok&gt;');
  }, processTimeout);
});

it.each(['xls', 'ods'])('refuses a %s log read-back that lost a character without replacing it', async (ext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-legacy-log-'));
  try {
    const original = Buffer.from('original');
    const file = `log.${ext}`;
    fs.writeFileSync(path.join(folder, file), original);
    const convert = Object.assign(async () => '', {
      id: 'test',
      edit: async () => Buffer.from('edited'),
      sheets: async (file: string) => [{
        name: SHEET, grid: [[path.basename(file).startsWith('out') ? 'a\nb' : 'old']],
      }],
    });
    const result = await nodeQaLogs({ convert }).save({
      folder, file, sheet: SHEET, stamp: sha256(original),
      steps: [{ kind: 'cell', row: 0, col: 0, value: 'a\rb' }],
    });
    expect(result).toMatchObject({
      ok: false, error: { kind: 'rejected', message: expect.stringMatching(/Q&A log!A1.*U\+000D/) },
    });
    expect(fs.readFileSync(path.join(folder, file))).toEqual(original);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, processTimeout);

it('restores export text that OpenDocument cannot carry', async () => {
  const converter = Object.assign(async () => '', { id: 'test', workbook: async () => book() });
  const value = 'a\u000bb\rc\r\nd';
  const result = await libreOfficeSheets(converter).write(SHEET, [[value]]);
  expectOk(result);
  if (!result.ok) return;
  const cells = xlsxCells(result.value.bytes, 'xl/worksheets/sheet1.xml', new Set(['A1']));
  expect(cells.get('A1')).toBe(value);
});

it('names the unrepresentable export sheet-name character', async () => {
  const converter = Object.assign(async () => '', { id: 'test', workbook: async () => book() });
  const result = await libreOfficeSheets(converter).write('Invalid\u000bname', [['text']]);
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/sheet name.*U\+000B/i) } });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
