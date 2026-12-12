import { expect, it, vi } from 'vitest';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { verifyXlsxEdit } from '../../src/backend/xlsxReadBack';
import * as zipParts from '../../src/backend/zipParts';
import { relsPart } from './fixtures/officeParts';
import { zipOf } from './fixtures/zipOf';

const { readZip, setPart, writeZip } = zipParts;

const sheet = 'xl/worksheets/sheet1.xml';
const untouched = 'xl/styles.xml';
const worksheet = (value: string) =>
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`;

function verifyEdit(actualCell: string, actualStyles: string) {
  const bytes = zipOf({ [sheet]: worksheet('old'), [untouched]: '<styles/>' });
  const edited = readZip(bytes);
  setPart(edited, sheet, worksheet(actualCell));
  if (actualStyles !== '<styles/>') setPart(edited, untouched, actualStyles);
  verifyXlsxEdit(readZip(bytes), writeZip(edited), new Set([sheet]), sheet, new Map([['A1', 'a\rb']]));
}

it('refuses a changed untouched part even when the written cell matches', () => {
  expect(() => verifyEdit('a_x000D_b', '<styles changed="yes"/>')).toThrow('Workbook part xl/styles.xml changed');
});

it('refuses a written cell that folds CR to LF even when untouched parts match', () => {
  expect(() => verifyEdit('a\nb', '<styles/>')).toThrow('Cell A1 did not read back as written');
});

function workbook(): Uint8Array {
  return zipOf({
    'xl/workbook.xml': '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Log" sheetId="1" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relsPart(
      '<Relationship Id="sheet" Type="urn:office/worksheet" Target="worksheets/sheet1.xml"/>',
    ),
    [sheet]: worksheet('old'),
    [untouched]: '<styles/>',
  });
}

it('writes exact cell text bytes and verifies they read back as intended', () => {
  const value = `  Québec &amp; <draft> "A"'\r  `;
  const edited = editXlsx(workbook(), 'Log', [{ kind: 'cell', row: 0, col: 0, value }]);
  expect(zipParts.partText(readZip(edited), sheet)).toContain(
    `xml:space="preserve">  Québec &amp;amp; &lt;draft&gt; "A"'_x000D_  </t>`,
  );
});

it('validates the serialized workbook before returning an edit', () => {
  const bytes = workbook();
  // Simulate damage during serialization, after the edit has collected its expected cell values.
  const writer = vi.spyOn(zipParts, 'writeZip').mockImplementation((zip) => {
    setPart(zip, untouched, '<styles changed="yes"/>');
    return writeZip(zip);
  });
  try {
    expect(() => editXlsx(bytes, 'Log', [{ kind: 'cell', row: 0, col: 0, value: 'new' }]))
      .toThrow('Workbook part xl/styles.xml changed');
  } finally {
    writer.mockRestore();
  }
});

const dimensioned = (prefix: string, ref: string, rows: number) => {
  const tag = prefix ? `${prefix}:` : '';
  const xmlns = prefix ? `xmlns:${prefix}` : 'xmlns';
  const data = Array.from({ length: rows }, (_, index) => {
    const n = index + 1;
    return `<${tag}row r="${n}"><${tag}c r="A${n}" t="inlineStr"><${tag}is><${tag}t>row ${n}</${tag}t></${tag}is>` +
      `</${tag}c></${tag}row>`;
  }).join('');
  return `<${tag}worksheet ${xmlns}="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<${tag}dimension ref="${ref}"/><${tag}sheetData>${data}</${tag}sheetData></${tag}worksheet>`;
};

const dimensionAfterEdit = (prefix: string, ref: string, rows: number, added: number, column = 0) => {
  const source = readZip(workbook());
  setPart(source, sheet, dimensioned(prefix, ref, rows));
  const edited = editXlsx(writeZip(source), 'Log', [
    { kind: 'rows', after: rows - 1, count: added },
    { kind: 'cell', row: rows, col: column, value: 'new' },
  ]);
  const tag = prefix ? `${prefix}:` : '';
  const text = zipParts.partText(readZip(edited), sheet) ?? '';
  return new RegExp(`<${tag}dimension ref="([^"]*)"`).exec(text)?.[1];
};

it.each([
  ['a single cell', '', 'A1', 1, 0, 'A1:A3'],
  ['a single cell in a prefixed sheet', 'x', 'A1', 1, 0, 'A1:A3'],
  ['a single cell outside column A', '', 'C5', 5, 0, 'C5:C7'],
  ['a one-cell range', '', 'A1:A1', 1, 0, 'A1:A3'],
  ['a range', '', 'A1:C2', 2, 0, 'A1:C4'],
  ['a range that already holds the new rows', '', 'A1:C9', 2, 0, 'A1:C9'],
  ['a single cell when the new cell is in a later column', '', 'A1', 1, 2, 'A1:C3'],
  ['a range narrower than the new cell', '', 'A1:A2', 2, 2, 'A1:C4'],
])('grows the dimension of %s to the last row and column written', (_, prefix, ref, rows, column, grown) => {
  expect(dimensionAfterEdit(prefix, ref, rows, 2, column)).toBe(grown);
});

it('grows the dimension to the last row of a sheet with 3000 rows', () => {
  expect(dimensionAfterEdit('', 'A1:A3000', 3000, 40)).toBe('A1:A3040');
});
