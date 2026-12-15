// A Q&A log at the size of a real deal, as Excel would keep it: one sheet, a header row, text cells.
import { strToU8, zipSync } from 'fflate';
import { diligenceQuestions } from './dealList';

export const SCALE_COLUMNS = ['No.', 'Question', 'Submitted by', 'Response', 'Status'];
// This hand-written worksheet puts the question text directly inside XML.
const wording = diligenceQuestions().filter((text) => !/[&<>]/.test(text));
/** The question of row `number`; past the end of the list the wording repeats with its number. */
export const scaleQuestion = (number: number) => {
  const text = wording[(number - 1) % wording.length];
  return number > wording.length ? `${text} (${number})` : text;
};
export const scaleAnswer = (i: number) => `Answer ${i}, as agreed with counsel on October ${1 + (i % 28)}`;
/** What the app sent last time: every answer of the first 150 rows, two in three after that. */
export const priorResponse = (i: number) => i <= 150 || i % 3 ? scaleAnswer(i) : '';

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

const xml = (body: string) => strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${body}`);
const cell = (col: number, row: number, value: string) =>
  `<c r="${'ABCDE'[col]}${row}" t="inlineStr"><is><t>${value}</t></is></c>`;
const rowOf = (row: number, values: string[]) =>
  `<row r="${row}">${values.map((value, col) => cell(col, row, value)).join('')}</row>`;

/** Row i of the log: 150 answers changed in the file by someone else, the rest as the app sent them. */
function scaleRow(i: number): string[] {
  const theirs = i <= 150 ? `${scaleAnswer(i)}; confirmed by the sponsor` : priorResponse(i);
  return [String(i), scaleQuestion(i), i % 2 ? 'Lender A' : 'Bidder C', theirs, theirs ? 'Answered' : 'Open'];
}

/** The .xlsx bytes of a log of `rows` questions on the sheet "Log". */
export function scaleWorkbook(rows: number): Uint8Array {
  const lines = [rowOf(1, SCALE_COLUMNS)];
  for (let i = 1; i <= rows; i++) lines.push(rowOf(i + 1, scaleRow(i)));
  return zipSync({
    '[Content_Types].xml': xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + `<Override PartName="/xl/workbook.xml" ContentType="${SHEET_TYPE}.sheet.main+xml"/>`
      + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET_TYPE}.worksheet+xml"/></Types>`),
    '_rels/.rels': xml(`<Relationships xmlns="${PACKAGE_REL}">`
      + `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': xml(`<workbook xmlns="${MAIN}" xmlns:r="${REL}">`
      + '<sheets><sheet name="Log" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': xml(`<Relationships xmlns="${PACKAGE_REL}">`
      + `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    'xl/worksheets/sheet1.xml': xml(`<worksheet xmlns="${MAIN}"><sheetData>${lines.join('')}</sheetData></worksheet>`),
  });
}
