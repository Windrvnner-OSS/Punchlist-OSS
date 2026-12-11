import fs from 'node:fs';
import { isSheetName } from '../domain/sheets';
import type { Converter } from './convert';
import { decodeCellText } from '../domain/cellText';
import { chained } from '../domain/errors';
import { SPREADSHEET, THREADED_COMMENT } from './ooxmlNames';
import { relationships, relationshipsPart, WORKBOOK_PART, workbookSheets } from './ooxmlPackage';
import { unzip, unzipInto } from './officeText';
import { namedXml, readSmallXml, type XmlNode, xmlAttribute, xmlChild, xmlChildren } from './xmlStream';

interface CellComment { sheet: string; cell: string; by: string; at: string; text: string }

const COMMENT_WORKBOOK = /\.xls[xm]$/i;

/** Reuse Calc's workbook preview for notes in non-OOXML workbooks (evidence projection audit). */
export async function workbookComments(
  file: string, previewWorkbook: Converter['previewWorkbook'], bytes?: Uint8Array,
): Promise<CellComment[]> {
  if (COMMENT_WORKBOOK.test(file)) return sheetComments(bytes ?? fs.readFileSync(file));
  if (!isSheetName(file) || /\.csv$/i.test(file)) return [];
  if (!previewWorkbook) throw new Error('No workbook converter is available to read cell notes');
  return sheetComments(await previewWorkbook(file));
}

type SheetPart = { target: string; threaded: boolean };
const PACKAGE_RELS = '_rels/.rels';
const PERSON = /^xl\/persons\/[^/]+\.xml$/;

const attr = (node: XmlNode, name: string) => xmlAttribute(node.tag, '', name) ?? '';
const xmlOf = (parts: ReadonlyMap<string, Buffer>, name: string) => parts.get(name)?.toString('utf8');

function threadedRows(root: XmlNode, sheet: string, people: Map<string, string>) {
  if (!namedXml(root, THREADED_COMMENT, 'ThreadedComments')) throw new Error('Unknown threaded comments root');
  return xmlChildren(root, THREADED_COMMENT, 'threadedComment').map((node) => ({
    id: attr(node, 'id'),
    parent: attr(node, 'parentId'),
    comment: {
      sheet, cell: attr(node, 'ref'), by: people.get(attr(node, 'personId')) ?? '',
      at: attr(node, 'dT'), text: decodeCellText(xmlChild(node, THREADED_COMMENT, 'text')?.text ?? ''),
    },
  }));
}

function legacyRows(root: XmlNode, sheet: string): CellComment[] {
  if (!namedXml(root, SPREADSHEET, 'comments')) throw new Error('Unknown legacy comments root');
  const authors = xmlChildren(xmlChild(root, SPREADSHEET, 'authors'), SPREADSHEET, 'author')
    .map(({ text }) => decodeCellText(text));
  const list = xmlChild(root, SPREADSHEET, 'commentList');
  return xmlChildren(list, SPREADSHEET, 'comment').map((node) => {
    const by = authors[Number(attr(node, 'authorId'))] ?? '';
    const body = xmlChild(node, SPREADSHEET, 'text');
    const runs = (body?.children ?? []).flatMap((child) => {
      if (namedXml(child, SPREADSHEET, 't')) return [child.text];
      if (namedXml(child, SPREADSHEET, 'r')) return [xmlChild(child, SPREADSHEET, 't')?.text ?? ''];
      return [];
    });
    return { sheet, cell: attr(node, 'ref'), by, at: '', text: runs.map(decodeCellText).join('') };
  });
}

function sheetCommentParts(parts: ReadonlyMap<string, Buffer>, file: string): SheetPart[] {
  const links = relationships(xmlOf(parts, relationshipsPart(file)), file);
  return [...links.values()].flatMap(({ type, target }) =>
    type === 'comments' || type === 'threadedComment' ? [{ target, threaded: type === 'threadedComment' }] : []);
}

function commentsAtCells(legacy: CellComment[], threaded: ReturnType<typeof threadedRows>): CellComment[] {
  const ids = new Map(threaded.map(({ id, comment }) => [id, comment]));
  const notes: CellComment[] = [];
  for (const note of legacy) {
    const thread = note.by.startsWith('tc=') && ids.get(note.by.slice(3));
    // Excel displays a thread at the cell named by its matching compatibility note (#1785).
    if (thread) thread.cell = note.cell;
    else notes.push(note);
  }
  for (const { parent, comment } of threaded) {
    if (parent) comment.cell = ids.get(parent)?.cell || comment.cell;
    if (!comment.cell) throw new Error('An Excel comment has no cell reference');
    notes.push(comment);
  }
  return notes;
}

function sheetRows(files: ReadonlyMap<string, Buffer>, name: string, parts: SheetPart[], people: Map<string, string>) {
  const legacy: CellComment[] = [];
  const threaded: ReturnType<typeof threadedRows> = [];
  for (const part of parts) {
    const xml = xmlOf(files, part.target);
    if (xml === undefined) throw new Error(`An Excel comment part is missing: ${part.target}`);
    try {
      const root = readSmallXml(xml);
      if (part.threaded) {
        for (const row of threadedRows(root, name, people)) threaded.push(row);
      } else {
        for (const note of legacyRows(root, name)) legacy.push(note);
      }
    } catch (error) {
      throw chained(`Reading Excel comment part ${part.target}`, error);
    }
  }
  return commentsAtCells(legacy, threaded);
}

/** Read comments alongside the workbook grid. The worksheet relationships supply their owners (#1785). */
export function sheetComments(bytes: Uint8Array): CellComment[] {
  const meta = unzip(bytes, (name) => name === PACKAGE_RELS);
  const packageLinks = relationships(xmlOf(meta, PACKAGE_RELS), '');
  const workbook = [...packageLinks.values()].find(({ type }) => type === 'officeDocument')?.target ?? WORKBOOK_PART;
  const workbookRels = relationshipsPart(workbook);
  unzipInto(bytes, (name) => name === workbook || name === workbookRels, meta);
  const xml = xmlOf(meta, workbook);
  if (xml === undefined) return [];
  const links = relationships(xmlOf(meta, workbookRels), workbook);
  const entries = workbookSheets(xml, links);
  const sheetRels = new Set(entries.flatMap(({ target }) => target ? [relationshipsPart(target)] : []));
  if (sheetRels.size) unzipInto(bytes, (name) => sheetRels.has(name) && !meta.has(name), meta);
  const sheets = entries.map(({ name, target }) => ({
    name: decodeCellText(name), parts: target ? sheetCommentParts(meta, target) : [],
  }));
  const wanted = new Set(sheets.flatMap(({ parts }) => parts.map(({ target }) => target)));
  if (!wanted.size) return [];
  unzipInto(bytes, (name) => (wanted.has(name) || PERSON.test(name)) && !meta.has(name), meta);
  const people = new Map<string, string>();
  for (const [part, data] of meta) {
    if (!PERSON.test(part)) continue;
    const root = readSmallXml(data.toString('utf8'));
    for (const node of xmlChildren(root, THREADED_COMMENT, 'person')) {
      people.set(attr(node, 'id'), decodeCellText(attr(node, 'displayName')));
    }
  }
  return sheets.flatMap(({ name, parts }) => sheetRows(meta, name, parts, people));
}
