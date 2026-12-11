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
