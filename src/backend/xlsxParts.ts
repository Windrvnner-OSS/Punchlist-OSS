import { SPREADSHEET } from './ooxmlNames';
import { readSmallXml, xmlAttribute, xmlChild, xmlChildren, type XmlNode } from './xmlStream';
import { decodeCellText } from '../domain/cellText';
import { findSheet } from '../domain/sheets';
import { relationships, relationshipsPart, WORKBOOK_PART, workbookSheets } from './ooxmlPackage';
import { partText, type ZipPackage } from './zipParts';

export const colOf = (ref: string) => {
  const columnLetters = [...(/^[A-Z]+/.exec(ref)?.[0] ?? 'A')];
  return columnLetters.reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
};

export const workbookRelationships = (zip: ZipPackage, part: string) =>
  relationships(partText(zip, relationshipsPart(part)) ?? undefined, part);

export const nodeAttribute = (node: XmlNode | undefined, name: string): string | undefined =>
  node && xmlAttribute(node.tag, '', name);

export const numberAttr = (node: XmlNode | undefined, name: string) => {
  const value = nodeAttribute(node, name);
  return value === undefined ? undefined : Number(value);
};

export const enabled = (value?: string) => value === '1' || value === 'true';

function sheets(zip: ZipPackage) {
  const workbook = partText(zip, WORKBOOK_PART);
  if (workbook === null) throw new Error('the file has no workbook');
  return workbookSheets(workbook, workbookRelationships(zip, WORKBOOK_PART))
    .map(({ name, target }) => ({ name: decodeCellText(name), target }));
}

export function sheetNames(zip: ZipPackage): string[] {
  return sheets(zip).map(({ name }) => name);
}

export function workbookSheetPart(zip: ZipPackage, sheet: string): string {
  const target = findSheet(sheets(zip), sheet, ({ name }) => name)?.target;
  if (target) return target;
  throw new Error(`the file has no sheet named ${sheet}`);
}

export function workbookPartText(zip: ZipPackage, type: string): string {
  const part = [...workbookRelationships(zip, WORKBOOK_PART).values()].find((link) => link.type === type);
  return (part && partText(zip, part.target)) ?? '';
}

export const workbookStylesXml = (zip: ZipPackage): XmlNode | undefined => {
  const xml = workbookPartText(zip, 'styles');
  return xml ? readSmallXml(xml) : undefined;
};

export function inherits(own: XmlNode | undefined, apply: string): boolean {
  const flag = nodeAttribute(own, apply);
  return flag !== undefined && !enabled(flag);
}

export function formatIndex(own: XmlNode | undefined, base: XmlNode | undefined, id: string, apply: string): number {
  const inherited = numberAttr(base, id) ?? 0;
  return inherits(own, apply) ? inherited : numberAttr(own, id) ?? inherited;
}

export function readCellFormats(
  zip: ZipPackage, root = workbookStylesXml(zip),
) {
  const customFormats = new Map(xmlChildren(xmlChild(root, SPREADSHEET, 'numFmts'), SPREADSHEET, 'numFmt').map(node => [
    Number(nodeAttribute(node, 'numFmtId')),
    nodeAttribute(node, 'formatCode') ?? '',
  ]));
  const cellXfs = xmlChildren(xmlChild(root, SPREADSHEET, 'cellXfs'), SPREADSHEET, 'xf');
  const baseXfs = xmlChildren(xmlChild(root, SPREADSHEET, 'cellStyleXfs'), SPREADSHEET, 'xf');
  const cellFormats = (cellXfs.length ? cellXfs : [undefined]).map((own) => {
    const base = baseXfs[numberAttr(own, 'xfId') ?? 0];
    return { own, base, number: formatIndex(own, base, 'numFmtId', 'applyNumberFormat') };
  });
  return { customFormats, cellFormats, baseXfs };
}
