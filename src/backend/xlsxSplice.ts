import { inNamespace, SPREADSHEET } from './ooxmlNames';
import { colOf } from './xlsxParts';
import { readXml, xmlAttribute, type XmlTag } from './xmlStream';

interface Element {
  tag: XmlTag;
  start: number;
  openEnd: number;
  end: number;
}

interface Cell {
  source?: Element;
  style?: string;
  formula?: boolean;
  nonblank?: boolean;
  replacement?: string;
}

interface Row {
  source?: Element;
  style?: string;
  customFormat?: string;
  /** an existing empty row that a new question took: it must show, as a new row does (Codex review of #1152) */
  reused?: boolean;
  cells: Map<number, Cell>;
}

export type { Row };

const attr = (tag: XmlTag, name: string) => xmlAttribute(tag, '', name);

export const xlsxPrefix = ({ prefix }: XmlTag): string => prefix ? `${prefix}:` : '';

interface Grid {
  data: Element;
  rows: Map<number, Row>;
  merges: string[];
}

interface GridReader {
  data?: Element;
  row?: Row;
  cell?: Cell;
  number: number;
  column: number;
  rows: Map<number, Row>;
  merges: string[];
}

function readRow(reader: GridReader, source: Element): void {
  const { tag } = source;
  const number = Number(attr(tag, 'r') ?? reader.number + 1);
  if (number <= reader.number || !Number.isSafeInteger(number)) throw new Error('Out-of-order worksheet rows');
  reader.number = number;
  reader.column = -1;
  reader.row = { source, style: attr(tag, 's'), customFormat: attr(tag, 'customFormat'), cells: new Map() };
  reader.rows.set(number, reader.row);
}

function readCell(reader: GridReader, source: Element): void {
  const ref = attr(source.tag, 'r');
  const col = ref ? colOf(ref) : reader.column + 1;
  if (col <= reader.column) throw new Error('Out-of-order worksheet cells');
  reader.column = col;
  reader.cell = { source, style: attr(source.tag, 's') };
  reader.row?.cells.set(col, reader.cell);
}

function readGridMerge(reader: GridReader, tag: XmlTag, parent: Element | undefined): void {
  if (parent?.tag.local !== 'mergeCells' || !inNamespace(parent.tag.uri, SPREADSHEET)) return;
  const ref = attr(tag, 'ref');
  if (ref !== undefined) reader.merges.push(ref);
}

function readGridValue(cell: Cell | undefined, parent: Element | undefined, tag: XmlTag): void {
  if (!cell || parent !== cell.source) return;
  cell.nonblank = true;
  if (tag.local === 'f') cell.formula = true;
}

function openGridElement(reader: GridReader, element: Element, parent: Element | undefined, depth: number): void {
  const { tag } = element;
  if (!inNamespace(tag.uri, SPREADSHEET)) return;
  if (!parent && tag.local !== 'worksheet') throw new Error('Unknown worksheet root');
  switch (tag.local) {
    case 'sheetData':
      if (depth === 2 && parent?.tag.local === 'worksheet') reader.data = element;
      break;
    case 'row':
      if (parent === reader.data) readRow(reader, element);
      break;
    case 'c':
      if (parent === reader.row?.source) readCell(reader, element);
      break;
    case 'v':
    case 'is':
    case 'f':
      readGridValue(reader.cell, parent, tag);
      break;
    case 'mergeCell':
      readGridMerge(reader, tag, parent);
      break;
  }
}

/** Locate only SpreadsheetML records and retain their exact source spans for splicing (#426, #1152). */
export function readXlsxGrid(xml: string): Grid {
  const stack: Element[] = [];
  const reader: GridReader = { number: 0, column: -1, rows: new Map(), merges: [] };
  let start = 0;
  readXml(xml, {
    start: (position) => { start = xml.lastIndexOf('<', position - 1); },
    open: (tag, position) => {
      const element = { tag, start, openEnd: position, end: position };
      const parent = stack.at(-1);
      stack.push(element);
      openGridElement(reader, element, parent, stack.length);
    },
    close: (_tag, position) => {
      const element = stack.pop();
      if (!element) throw new Error('Missing worksheet element');
      element.end = position;
      if (reader.cell?.source === element) reader.cell = undefined;
      if (reader.row?.source === element) reader.row = undefined;
    },
  });
  if (!reader.data) throw new Error('the sheet has no cells');
  return { data: reader.data, rows: reader.rows, merges: reader.merges };
}

interface Replacement { source?: Element; text?: string }

function spliceChildren(xml: string, container: Element, replacements: Replacement[], open?: string): string {
  const pieces: string[] = [open ?? xml.slice(container.start, container.openEnd)];
  let at = container.openEnd;
  if (container.tag.isSelfClosing) {
    pieces[0] = pieces[0].replace(/\/>$/, '>');
    for (const { text } of replacements) pieces.push(text ?? '');
    pieces.push(`</${container.tag.name}>`);
    return pieces.join('');
  }
  let inserted: string[] = [];
  for (const { source, text } of replacements) {
    if (!source) {
      if (text !== undefined) inserted.push(text);
      continue;
    }
    pieces.push(xml.slice(at, source.start), inserted.join(''), text ?? xml.slice(source.start, source.end));
    at = source.end;
    inserted = [];
  }
  pieces.push(inserted.join(''), xml.slice(at, container.end));
  return pieces.join('');
}

const ordered = <Item>(items: Map<number, Item>) => [...items].sort(([left], [right]) => left - right);

/** a row's start tag with nothing that hides it (a filter, a collapsed group) or fixes its height */
const shownRow = (open: string) =>
  open.replace(/\s(?:hidden|outlineLevel|collapsed|ht|customHeight|thickBot|thickTop)\s*=\s*(?:"[^"]*"|'[^']*')/g, '');

function renderRow(xml: string, number: number, row: Row, prefix: string): string | undefined {
  const entries = ordered(row.cells);
  if (row.source && !entries.some(([, cell]) => cell.replacement !== undefined)) return undefined;
  const cells = entries.map(([, cell]) => ({ source: cell.source, text: cell.replacement }));
  if (row.source) {
    const start = xml.slice(row.source.start, row.source.openEnd);
    const open = (row.reused ? shownRow(start) : start).replace(/\sspans\s*=\s*(?:"[^"]*"|'[^']*')/, '');
    return spliceChildren(xml, row.source, cells, open);
  }
  const style = row.style ? ` s="${row.style}"` : '';
  const custom = row.customFormat ? ` customFormat="${row.customFormat}"` : '';
  return `<${prefix}row r="${number}"${style}${custom}>${cells.map(({ text }) => text).join('')}</${prefix}row>`;
}

/** Copy every byte around changed cells and rows, including whitespace, comments and foreign markup (#1152). */
export function spliceXlsxGrid(xml: string, grid: Grid): string {
  const rows = ordered(grid.rows).map(([number, row]) => ({
    source: row.source, text: renderRow(xml, number, row, xlsxPrefix(grid.data.tag)),
  }));
  return xml.slice(0, grid.data.start) + spliceChildren(xml, grid.data, rows) + xml.slice(grid.data.end);
}
