import { crc32 } from 'node:zlib';
import { writeZip } from '../../../src/backend/zipParts';
import { colName } from '../../../src/domain/sheets';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const officeRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
export const worksheetPart = 'xl/worksheets/sheet1.xml';

const styles = `<styleSheet xmlns="${spreadsheet}">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function workbook(worksheet: string, name = 'Display'): Uint8Array {
  const parts = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="${mime}.styles+xml"/>
      <Override PartName="/${worksheetPart}" ContentType="${mime}.worksheet+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageRel}">
      <Relationship Id="rId1" Type="${officeRel}/officeDocument" Target="xl/workbook.xml"/>
    </Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${officeRel}">
      <sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageRel}">
      <Relationship Id="rId1" Type="${officeRel}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${officeRel}/styles" Target="styles.xml"/>
    </Relationships>`,
    'xl/styles.xml': styles,
    [worksheetPart]: `<worksheet xmlns="${spreadsheet}">${worksheet}</worksheet>`,
  };
  return writeZip({
    entries: Object.entries(parts).map(([name, xml]) => {
      const data = Buffer.from(xml);
      return {
        name, data, crc: crc32(data), size: data.length, usize: data.length,
        method: 0, flags: 0, time: 0, date: 33, made: 20, version: 20, attrs: 0,
        extra: new Uint8Array(), comment: new Uint8Array(),
      };
    }),
  });
}

const textCell = (address: string, text: string) => `<c r="${address}" t="inlineStr"><is><t>${text}</t></is></c>`;

export function coordinateWorkbook(multiline = false): Uint8Array {
  return workbook(`
    <cols><col min="4" max="4" width="12" customWidth="1" hidden="1"/></cols>
    <sheetData>
      <row r="3">${textCell('C3', 'Before hidden column')}${textCell('D3', 'In hidden column')}</row>
      <row r="4" hidden="1">${textCell('C4', 'In hidden row')}</row>
      <row r="5">${textCell('E5', 'Merge anchor')}</row>
      ${multiline ? `<row r="6">${textCell('C6', 'First line\nSecond line')}</row>` : ''}
      <row r="7"><c r="G7" s="1"><v>1234.5</v></c></row>
    </sheetData>
    <mergeCells count="1"><mergeCell ref="E5:F6"/></mergeCells>
  `);
}

export function pagingWorkbook(rowCount: number, columnCount: number, name?: string): Uint8Array {
  const columns = Array.from({ length: columnCount }, (_, index) => colName(index));
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const row = index + 1;
    const cells = columns.map((column) => textCell(`${column}${row}`, `Entry ${column}${row}`));
    return `<row r="${row}">${cells.join('')}</row>`;
  });
  return workbook(`<sheetData>${rows.join('')}</sheetData>`, name);
}
