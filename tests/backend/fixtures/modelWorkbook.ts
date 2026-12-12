import { OFFICE_REL, SPREADSHEET } from '../../../src/backend/ooxmlNames';
import { colName, type Sheet } from '../../../src/domain/sheets';
import { commentWorkbookParts } from './commentWorkbook';
import { relsPart } from './officeParts';
import { zipOf } from './zipOf';

const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  .replaceAll('\r', '&#13;');

function sheetXml(grid: Sheet['grid']): string {
  const rows = grid.map((row, index) => {
    const address = index + 1;
    const cells = row.map((text, column) => text === '' ? '' :
      `<c r="${colName(column)}${address}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`);
    return cells.some(Boolean) ? `<row r="${address}">${cells.join('')}</row>` : '';
  });
  return `<worksheet xmlns="${SPREADSHEET.transitional}"><sheetData>${rows.join('')}</sheetData></worksheet>`;
}

export function modelWorkbookFixture(sheets: Sheet[], withLateComment = false): Uint8Array {
  const relationship = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="${OFFICE_REL.transitional}/${type}" Target="${target}"/>`;
  const override = (part: string, type: string) => `<Override PartName="/${part}" ContentType="${mime}.${type}+xml"/>`;
  const overrides = [override('xl/workbook.xml', 'sheet.main')];
  const workbookRels: string[] = [];
  const workbookSheets: string[] = [];
  const parts: Record<string, string> = {};
  for (const [index, { name, grid }] of sheets.entries()) {
    const number = index + 1;
    const filename = `worksheets/sheet${number}.xml`;
    const part = `xl/${filename}`;
    overrides.push(override(part, 'worksheet'));
    workbookRels.push(relationship(`rId${number}`, 'worksheet', filename));
    workbookSheets.push(`<sheet name="${xml(name)}" sheetId="${number}" r:id="rId${number}"/>`);
    parts[part] = sheetXml(grid);
  }
  parts['_rels/.rels'] = relsPart(relationship('rId1', 'officeDocument', 'xl/workbook.xml'));
  parts['xl/workbook.xml'] = `<workbook xmlns="${SPREADSHEET.transitional}" xmlns:r="${OFFICE_REL.transitional}">`
    + `<sheets>${workbookSheets.join('')}</sheets></workbook>`;
  parts['xl/_rels/workbook.xml.rels'] = relsPart(workbookRels.join(''));
  if (withLateComment) {
    const note = commentWorkbookParts(1, 0)['xl/comments8.xml'];
    parts['xl/comments8.xml'] = note.replace('A1', 'C4999');
    parts[`xl/worksheets/_rels/sheet${sheets.length}.xml.rels`] =
      relsPart(relationship('note', 'comments', '../comments8.xml'));
    overrides.push(override('xl/comments8.xml', 'comments'));
  }
  parts['[Content_Types].xml'] = `<Types xmlns="${contentTypes}">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + `${overrides.join('')}</Types>`;
  return zipOf(parts);
}
