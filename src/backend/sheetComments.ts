import path from 'node:path';
import { unzip } from './officeText';
import { attribute, completeElements, elements, openingTags, relatedPart, RELATIONSHIP, xmlText } from './officeXml';

export interface CellComment { sheet: string; cell: string; by: string; at: string; text: string }

export const COMMENT_WORKBOOK = /\.xls[xm]$/i;

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';

type SheetPart = { target: string; threaded: boolean };
const PERSON = /^xl\/persons\/[^/]+\.xml$/;

function relationships(parts: ReadonlyMap<string, Buffer>, file: string) {
  const directory = path.posix.dirname(file);
  const rels = path.posix.join(directory, '_rels', `${path.posix.basename(file)}.rels`);
  return (parts.get(rels)?.toString('utf8') ?? '').matchAll(RELATIONSHIP);
}

/** Spreadsheet strings escape control characters and literal escape sequences in one pass (#1785). */
function sheetEscapes(text: string): string {
  return text.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function workbookSheets(parts: ReadonlyMap<string, Buffer>) {
  const targets = new Map<string, string>();
  for (const [rel] of relationships(parts, WORKBOOK)) {
    const target = relatedPart(rel, '/xl');
    if (target) targets.set(attribute(rel, 'Id'), target);
  }
  return Array.from(openingTags(parts.get(WORKBOOK)?.toString('utf8') ?? '', 'sheet'), ([tag]) => ({
    name: sheetEscapes(attribute(tag, 'name')),
    target: targets.get(/\s[\w.-]+:id\s*=\s*["']([^"']+)["']/.exec(tag)?.[1] ?? ''),
  }));
}

function threadedRows(xml: string, sheet: string, people: Map<string, string>) {
  return completeElements(xml, 'threadedComment').map(([, tag, body]) => ({
    id: attribute(tag, 'id'),
    parent: attribute(tag, 'parentId'),
    comment: {
      sheet, cell: attribute(tag, 'ref'), by: people.get(attribute(tag, 'personId')) ?? '',
      at: attribute(tag, 'dT'), text: sheetEscapes(xmlText(elements(body, 'text').next().value?.[2] ?? '')),
    },
  }));
}

function legacyRows(xml: string, sheet: string): CellComment[] {
  const authors = Array.from(elements(xml, 'author'), ([, , text]) => sheetEscapes(xmlText(text)));
  const rows: CellComment[] = [];
  for (const [, tag, body] of completeElements(xml, 'comment')) {
    const by = authors[Number(attribute(tag, 'authorId'))] ?? '';
    const text = Array.from(elements(body, 't'), ([, , content]) => sheetEscapes(xmlText(content))).join('');
    rows.push({ sheet, cell: attribute(tag, 'ref'), by, at: '', text });
  }
  return rows;
}

function sheetCommentParts(parts: ReadonlyMap<string, Buffer>, file: string): SheetPart[] {
  const wanted: SheetPart[] = [];
  for (const [rel] of relationships(parts, file)) {
    const kind = attribute(rel, 'Type').split('/').at(-1);
    if (kind !== 'comments' && kind !== 'threadedComment') continue;
    const target = relatedPart(rel, `/${path.posix.dirname(file)}`);
    if (!target) throw new Error('An Excel comment part is missing');
    wanted.push({ target, threaded: kind === 'threadedComment' });
  }
  return wanted;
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
    const xml = files.get(part.target)?.toString('utf8');
    if (!xml) throw new Error('An Excel comment part is missing');
    if (part.threaded) {
      for (const row of threadedRows(xml, name, people)) threaded.push(row);
    } else {
      for (const note of legacyRows(xml, name)) legacy.push(note);
    }
  }
  return commentsAtCells(legacy, threaded);
}

/** Read comments alongside the workbook grid. The worksheet relationships supply their owners (#1785). */
export function sheetComments(bytes: Uint8Array): CellComment[] {
  const meta = unzip(bytes, (name) => name === WORKBOOK || name === WORKBOOK_RELS
    || /^xl\/[^/]+\/_rels\/[^/]+\.xml\.rels$/.test(name) || PERSON.test(name));
  const sheets = workbookSheets(meta).map(({ name, target }) => ({
    name, parts: target ? sheetCommentParts(meta, target) : [],
  }));
  const wanted = new Set(sheets.flatMap(({ parts }) => parts.map(({ target }) => target)));
  if (!wanted.size) return [];
  const files = unzip(bytes, (name) => wanted.has(name));
  const people = new Map<string, string>();
  for (const [part, data] of meta) {
    if (!PERSON.test(part)) continue;
    for (const [tag] of openingTags(data.toString('utf8'), 'person')) {
      people.set(attribute(tag, 'id'), sheetEscapes(attribute(tag, 'displayName')));
    }
  }
  return sheets.flatMap(({ name, parts }) => sheetRows(files, name, parts, people));
}
