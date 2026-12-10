import { expect, it } from 'vitest';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { relsPart } from './fixtures/officeParts';
import { OFFICE_REL } from '../../src/backend/ooxmlNames';
import { verifyXlsxEdit, xlsxCells } from '../../src/backend/xlsxReadBack';
import { zipOf } from './fixtures/zipOf';
import { readZip } from '../../src/backend/zipParts';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const xml = (root: string, body: string) => `<renamed:${root} xmlns:renamed="${NS}">${body}</renamed:${root}>`;

it('reads exact inline and shared rich text without including phonetic guides', () => {
  const sheet = xml('worksheet', `<renamed:sheetData><renamed:row r="8">
    <renamed:c r="A8" t="inlineStr"><renamed:is>
      <renamed:r><renamed:t> _x000D_&#10;</renamed:t></renamed:r>
      <renamed:rPh sb="0" eb="1"><renamed:t>guide</renamed:t></renamed:rPh>
      <renamed:r><renamed:t>_x005F_x000D_&amp;</renamed:t></renamed:r>
    </renamed:is></renamed:c><renamed:c r="B8" t="s"><renamed:v>1</renamed:v></renamed:c>
    <renamed:c r="C8"><renamed:v>100</renamed:v></renamed:c>
    </renamed:row></renamed:sheetData>`);
  const shared = xml('sst', `<renamed:si><renamed:t>skip</renamed:t></renamed:si>
    <renamed:si><renamed:r><renamed:t>shared _x000b_ _x00</renamed:t></renamed:r>
    <renamed:r><renamed:t>0D_</renamed:t></renamed:r></renamed:si>`);
  const bytes = zipOf({
    'xl/worksheets/sheet.xml': sheet,
    'xl/sharedStrings.xml': shared,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="strings" Type="urn:office/sharedStrings" Target="sharedStrings.xml"/>
    </Relationships>`,
  });
  expect([...xlsxCells(bytes, 'xl/worksheets/sheet.xml', new Set(['A8', 'B8']))]).toEqual([
    ['A8', ' \r\n_x000D_&'], ['B8', 'shared \u000b _x000D_'],
  ]);
});

it('refuses new rows below a table whose totals row uses single-quoted XML attributes', () => {
  const sheet = xml('worksheet', '<renamed:sheetData><renamed:row r="5"/></renamed:sheetData>');
  const bytes = zipOf({
    'xl/workbook.xml': `<workbook xmlns="${NS}" xmlns:r="${OFFICE_REL.transitional}">
      <sheets><sheet name="Log" sheetId="1" r:id="sheet"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relsPart(
      '<Relationship Id="sheet" Type="urn:office/worksheet" Target="worksheets/sheet.xml"/>',
    ),
    'xl/worksheets/sheet.xml': sheet,
    'xl/worksheets/_rels/sheet.xml.rels': relsPart(
      '<Relationship Id="table" Type="urn:office/table" Target="../tables/table.xml"/>',
    ),
    'xl/tables/table.xml': `<renamed:table xmlns:renamed="${NS}" ref='A3:D5' totalsRowCount='1'/>`,
  });
  expect(() => editXlsx(bytes, 'Log', [{ kind: 'rows', after: 4, count: 1 }]))
    .toThrow(/the table ends in a totals row/);
});

it('verifies 256 untouched workbook package parts without reinterpreting their bytes', () => {
  const entries = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [
    `customXml/part${index}.xml`, `<record> É ${index}\r\n</record>`,
  ]));
  const sheet = 'xl/worksheets/sheet.xml';
  entries[sheet] = xml('worksheet', '<renamed:sheetData/>');
  const original = zipOf(entries);
  const verify = (bytes: Uint8Array) => verifyXlsxEdit(readZip(original), bytes, new Set([sheet]), sheet, new Map());
  expect(() => verify(original)).not.toThrow();
  const changed = 'customXml/part255.xml';
  expect(() => verify(zipOf({ ...entries, [changed]: entries[changed].replace('\r\n', '\n') })))
    .toThrow('Workbook part customXml/part255.xml changed');
});
