/**
 * Writing into an .xlsx or .xlsm by editing the package itself. Only the sheet written into is changed, and in
 * it only the rows given values; an Excel table whose last row is the one new rows go below grows to take them in.
 * Every other part (styles, tables' looks, macros, comments, other sheets) is copied byte for byte. LibreOffice, which
 * saves the whole workbook again, is kept for the formats this cannot open (.xls, .ods).
 */
import { SPREADSHEET } from './ooxmlNames';
import { namedXml, readSmallXml, xmlChild } from './xmlStream';
import { encodeCellText } from '../domain/cellText';
import { escapeXmlText } from '../domain/xmlEscape';
import { verifyXlsxEdit } from './xlsxReadBack';
import { sameSheetName, type SheetEdit } from '../domain/sheets';
import {
  colOf, readCellFormats, nodeAttribute, enabled, workbookRelationships, workbookSheetPart,
} from './xlsxParts';
import { readZip, partText, setPart, writeZip, type ZipPackage } from './zipParts';
import { readXlsxGrid, spliceXlsxGrid, xlsxPrefix, type Row } from './xlsxSplice';
import { noted } from '../ports/errorNotes';

/** column letters for a 0-based index, and back */
const letters = (index: number): string =>
  index < 26
    ? String.fromCharCode(65 + index)
    : letters(Math.floor(index / 26) - 1) + String.fromCharCode(65 + (index % 26));
type Range = { c0: number; c1: number; r0: number; r1: number };
/** the rows and columns a range such as "C3:D4" covers */
function span(ref: string): Range {
  const [first, last = first] = ref.split(':');
  const row = (cell: string) => Number(/\d+/.exec(cell)?.[0]);
  return { c0: colOf(first), c1: colOf(last), r0: row(first), r1: row(last) };
}
/** whether a merge hides the cell (`row` counted from 1): every cell it covers but its first */
function hiddenByMerge(merge: Range, col: number, row: number): boolean {
  const inside = col >= merge.c0 && col <= merge.c1 && row >= merge.r0 && row <= merge.r1;
  return inside && (col !== merge.c0 || row !== merge.r0);
}

/** Excel's built-in date formats */
const BUILT_IN_DATES = [14, 15, 16, 17, 22];
const DAY_MS = 86400000;
interface DateStyles {
  isDate: (style: string | undefined) => boolean;
  serial: (ymd: string) => number;
}
/**
 * Which cell styles show a date, and how the workbook counts days. A style shows a date when its number format is one
 * of Excel's built-in date formats (14 to 17 and 22) or a format of its own with a day or year in it, once its quoted
 * text, bracketed parts ([Red], [$-409]) and escaped characters are left out.
 */
function dateStyles(zip: ZipPackage): DateStyles {
  const { customFormats, cellFormats } = readCellFormats(zip);
  const ownDate = (id: number) => {
    const code = customFormats.get(id);
    return code !== undefined && /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  };
  const dateFormat = (id: number) => BUILT_IN_DATES.includes(id) || ownDate(id);
  const editableDates = cellFormats.map(({ number }) => dateFormat(number));
  const workbook = partText(zip, 'xl/workbook.xml') ?? '';
  const props = xmlChild(readSmallXml(workbook), SPREADSHEET, 'workbookPr');
  const in1904 = enabled(nodeAttribute(props, 'date1904'));
  const day0 = in1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  return {
    isDate: (style) => style !== undefined && editableDates[Number(style)] === true,
    serial: (ymd) => {
      const [year, month, day] = ymd.split('-').map(Number);
      const days = (Date.UTC(year, month - 1, day) - day0) / DAY_MS;
      // The 1900 system reserves serial 60 for the nonexistent February 29 (#2272).
      return !in1904 && days >= 60 ? days + 1 : days;
    },
  };
}

type Table = { type: string; target: string; xml: string | null };
function tableTotalsRow(xml: string | null): number | undefined {
  if (xml === null) return undefined;
  const root = readSmallXml(xml);
  if (!namedXml(root, SPREADSHEET, 'table')) return undefined;
  const ref = nodeAttribute(root, 'ref');
  return ref && Number(nodeAttribute(root, 'totalsRowCount') ?? 0) > 0 ? span(ref).r1 : undefined;
}

/** New questions must not land below a table's totals row. */
function refuseRowsBelowTotals(steps: SheetEdit[], tables: Table[]) {
  const insertions = steps.flatMap((step) => step.kind === 'rows' ? [step.after + 1] : []);
  if (!insertions.length) return;
  const totals = tables.map(({ xml }) => tableTotalsRow(xml));
  if (insertions.some((row) => totals.includes(row))) {
    throw new Error('the table ends in a totals row, so new questions can’t go below it');
  }
}

/** New empty rows below `after`, each with the look of row `after` (counted from 0) */
function addRows(rows: Map<number, Row>, step: { after: number; count: number }, prefix: string) {
  const template = rows.get(step.after + 1);
  for (let offset = 1; offset <= step.count; offset++) {
    const number = step.after + 1 + offset;
    const had = rows.get(number);
    if (had && [...had.cells.values()].some((cell) => cell.nonblank)) {
      throw new Error(`row ${number} of the sheet is not empty`);
    }
    if (had) {
      had.reused = true;
      continue;
    }
    const cells: Row['cells'] = new Map();
    for (const [col, cell] of template?.cells ?? []) {
      const style = cell.style ? ` s="${cell.style}"` : '';
      cells.set(col, { style: cell.style, replacement: `<${prefix}c r="${letters(col)}${number}"${style}/>` });
    }
    rows.set(number, { style: template?.style, customFormat: template?.customFormat, cells });
  }
}

interface CellContext {
  prefix: string;
  merges: Range[];
  dates: DateStyles;
  /** the style of a cell in the column that shows a date, if any cell does */
  columnDate: (col: number) => string | undefined;
}

type CellEdit = Extract<SheetEdit, { kind: 'cell' }>;

/** Write one value into its cell. */
function setCell(rows: Map<number, Row>, step: CellEdit, context: CellContext, wanted: Map<string, string>) {
  const n = step.row + 1;
  const row: Row = rows.get(n) ?? { cells: new Map() };
  const prefix = row.source ? xlsxPrefix(row.source.tag) : context.prefix;
  rows.set(n, row);
  const old = row.cells.get(step.col);
  const above = rows.get(n - 1)?.cells.get(step.col);
  const ref = `${letters(step.col)}${n}`;
  // a formula is never written over (others may build on it), nor a cell a merge covers, which Excel would not show
  if (old?.formula) throw new Error(`cell ${ref} holds a formula`);
  if (context.merges.some((merge) => hiddenByMerge(merge, step.col, n))) {
    throw new Error(`cell ${ref} is covered by a merged cell`);
  }
  const cell = cellXml(step, ref, old?.style, above?.style, { ...context, prefix });
  row.cells.set(step.col, { ...old, style: cell.style, replacement: cell.xml, nonblank: true });
  wanted.set(ref, cell.value);
}

/** The value as a cell, in the look of the cell it replaces, else of the one above. */
function cellXml(
  step: CellEdit,
  ref: string,
  ownStyle: string | undefined,
  aboveStyle: string | undefined,
  context: CellContext,
): { xml: string; value: string; style?: string } {
  const { prefix, dates } = context;
  let style = ownStyle ?? aboveStyle;
  // a date goes in as a date: in the cell's own date format, else, for a cell with no look of its own, in a date format
  // the column uses; otherwise as its text, so a cell styled some other way keeps its look
  const isYmd = step.date && typeof step.value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(step.value);
  const ymd = isYmd ? (step.value as string) : '';
  if (ymd && !dates.isDate(style) && ownStyle === undefined) {
    const columnStyle = context.columnDate(step.col);
    if (columnStyle) style = columnStyle;
  }
  if (ymd && dates.isDate(style)) {
    const value = String(dates.serial(ymd));
    return { xml: `<${prefix}c r="${ref}" s="${style}"><${prefix}v>${value}</${prefix}v></${prefix}c>`, value, style };
  }
  const styled = style ? ` s="${style}"` : '';
  if (typeof step.value === 'number') {
    const value = String(step.value);
    return { xml: `<${prefix}c r="${ref}"${styled}><${prefix}v>${value}</${prefix}v></${prefix}c>`, value, style };
  }
  const text = `<${prefix}t xml:space="preserve">${escapeXmlText(encodeCellText(step.value))}</${prefix}t>`;
  const xml = `<${prefix}c r="${ref}"${styled} t="inlineStr"><${prefix}is>${text}</${prefix}is></${prefix}c>`;
  return { xml, value: step.value, style };
}

/** where new rows went: below row `after` (counted from 1), `count` of them */
type Grown = { after: number; count: number };

/** a range that ends on a row new rows went below reaches them too, as it would if they were inserted in Excel */
function growRanges(text: string, grown: Grown, pattern: RegExp, close = '') {
  return text.replace(pattern, (whole, start: string, row: string) =>
    Number(row) === grown.after ? `${start}${grown.after + grown.count}${close}` : whole,
  );
}

/** The sheet's own parts that reach the rows new rows went below: color rules, dropdowns and merges. */
function growSheetParts(sheetXml: string, grownRows: Grown[], merges: Range[], prefix: string): string {
  let out = sheetXml;
  // a color rule or a dropdown that ends on that row reaches the new rows too
  const ruleRefs = /(<(?:\w+:)?(?:conditionalFormatting|dataValidation)\b[^>]*\ssqref=")([^"]*)"/g;
  for (const grown of grownRows) {
    out = out.replace(ruleRefs, (_m, start, refs: string) => {
      return `${start}${growRanges(refs, grown, /([A-Z]+\d+:[A-Z]+)(\d+)/g)}"`;
    });
  }
  // a merge across the row new rows copy the look of (two columns that make one) is made on each new row too
  const added: string[] = [];
  for (const grown of grownRows) {
    for (const merge of merges) {
      if (merge.r0 !== grown.after || merge.r1 !== grown.after || merge.c1 <= merge.c0) continue;
      for (let k = 1; k <= grown.count; k++) {
        const row = grown.after + k;
        added.push(`<${prefix}mergeCell ref="${letters(merge.c0)}${row}:${letters(merge.c1)}${row}"/>`);
      }
    }
  }
  if (!added.length) return out;
  const mergeCells = new RegExp(
    `(<${prefix}mergeCells\\b[^>]*?)(?:\\scount="(\\d+)")?([^>]*>)([\\s\\S]*?)(</${prefix}mergeCells>)`,
  );
  return out.replace(mergeCells, (_m, start, count, rest, body, end) => {
    const counted = count ? ` count="${Number(count) + added.length}"` : '';
    return `${start}${counted}${rest}${body}${added.join('')}${end}`;
  });
}

/** Grow only this sheet's qualified references; formulas may also name other sheets or contain quoted text. */
function growNameRanges(body: string, sheet: string, grownRows: Grown[]): string {
  // Numeric entities and bracketed references are outside this matcher; keep their whole definitions unchanged.
  if (body.includes('&#') || body.includes('[')) return body;
  const strings = '(?:"|&quot;)(?:(?:"|&quot;){2}|[^"&]|&(?!quot;))*(?:"|&quot;)';
  const quote = "(?:'|&apos;)";
  const quoted = `${quote}(?:${quote}{2}|[^'&]|&(?!apos;))+${quote}`;
  const qualifier = `(${quoted}|[\\p{L}\\p{N}_][\\p{L}\\p{M}\\p{N}_.]*)`;
  const refs = new RegExp(
    `${strings}|(?<![\\p{L}\\p{M}\\p{N}_.'\\]:])${qualifier}!\\$?[A-Z]+\\$?\\d+:\\$?[A-Z]+\\$?\\d+\\b`,
    'giu',
  );
  return body.replace(refs, (whole, qualified: string | undefined) => {
    if (!qualified) return whole;
    // The workbook is spliced, so match on the source but compare the decoded qualifier.
    const label = readSmallXml(`<name>${qualified}</name>`).text;
    const name = label.startsWith("'") ? label.slice(1, -1).replace(/''/g, "'") : label;
    if (!sameSheetName(name, sheet)) return whole;
    const rangeEnd = /(!\$?[A-Z]+\$?\d+:\$?[A-Z]+\$?)(\d+)\b/gi;
    return grownRows.reduce((text, grown) => growRanges(text, grown, rangeEnd), whole);
  });
}

/** a print area or other name for a range of this sheet that ends on that row reaches the new rows too */
function growNames(zip: ZipPackage, sheet: string, grownRows: Grown[], changed: Set<string>) {
  const workbook = partText(zip, 'xl/workbook.xml')!;
  const nameTag = /(<(?:\w+:)?definedName\b[^>]*>)([^<]*)(<\/(?:\w+:)?definedName>)/g;
  const names = workbook.replace(nameTag, (_whole, start, body: string, end) =>
    `${start}${growNameRanges(body, sheet, grownRows)}${end}`,
  );
  if (names !== workbook) {
    setPart(zip, 'xl/workbook.xml', names);
    changed.add('xl/workbook.xml');
  }
}

/** an Excel table that ends on the row new rows go below takes them in, so they keep its banding and filter */
function growTables(zip: ZipPackage, tables: Table[], grownRows: Grown[], changed: Set<string>) {
  for (const table of tables) {
    if (table.xml === null) continue;
    const ref = /(\sref="[A-Z]+\d+:[A-Z]+)(\d+)"/g;
    const next = grownRows.reduce((xml, grown) => growRanges(xml, grown, ref, '"'), table.xml);
    if (next !== table.xml) {
      setPart(zip, table.target, next);
      changed.add(table.target);
    }
  }
}

/** the edited workbook's bytes */
export function editXlsx(bytes: Uint8Array, sheet: string, steps: SheetEdit[]): Uint8Array {
  const original = readZip(bytes);
  const zip = { entries: original.entries.map((entry) => ({ ...entry })) };
  const part = workbookSheetPart(zip, sheet);
  const xml = partText(zip, part);
  if (xml === null) throw new Error('the sheet is missing');
  const grid = readXlsxGrid(xml);
  const { rows } = grid;
  const prefix = xlsxPrefix(grid.data.tag);
  const dates = dateStyles(zip);
  // the date format a column uses, looked for once per column: an update can write a date into each of 2,000 rows
  const columnDates = new Map<number, string | undefined>();
  const columnDate = (col: number) => {
    if (!columnDates.has(col)) {
      const styles = [...rows.values()].map((row) => row.cells.get(col)?.style);
      columnDates.set(col, styles.find((style) => dates.isDate(style)));
    }
    return columnDates.get(col);
  };
  const merges = grid.merges.map(span);
  const tables: Table[] = [...workbookRelationships(zip, part).values()]
    .filter((r) => r.type === 'table')
    .map((table) => ({ ...table, xml: partText(zip, table.target) }));
  refuseRowsBelowTotals(steps, tables);
  const grownRows: Grown[] = [];
  const wanted = new Map<string, string>();
  for (const step of steps) {
    if (step.kind === 'rows') {
      addRows(rows, step, prefix);
      grownRows.push({ after: step.after + 1, count: step.count });
    } else {
      setCell(rows, step, { prefix, merges, dates, columnDate }, wanted);
    }
  }
  let out = spliceXlsxGrid(xml, grid);
  out = out.replace(dimensionRef(prefix), (whole, ...parts) => grownDimension(whole, parts as DimensionParts, rows));
  setPart(zip, part, growSheetParts(out, grownRows, merges, prefix));
  const changed = new Set([part]);
  growNames(zip, sheet, grownRows, changed);
  growTables(zip, tables, grownRows, changed);
  const edited = writeZip(zip);
  verifyXlsxEdit(original, edited, changed, part, wanted);
  return edited;
}

/** The sheet's dimension reference: a range such as `A1:C40`, or a single cell such as `A1`. */
const dimensionRef = (prefix: string) =>
  new RegExp(`(<${prefix}dimension\\b[^>]*\\sref=")([A-Z]+)(\\d+)(?::([A-Z]+)(\\d+))?"`);

type DimensionParts = [head: string, firstColumn: string, firstRow: string, lastColumn?: string, lastRow?: string];

/**
 * The dimension tag text, grown to the sheet's actual last row and last column. A single cell becomes a range.
 * The text is returned unchanged when the grid already fits inside it.
 */
function grownDimension(whole: string, parts: DimensionParts, rows: Map<number, Row>): string {
  const [head, firstColumn, firstRow, lastColumn = firstColumn, lastRow = firstRow] = parts;
  const gridColumn = [...rows.values()].reduce((widest, { cells }) => Math.max(widest, ...cells.keys()), 0);
  const column = Math.max(colOf(lastColumn), gridColumn);
  const row = [...rows.keys()].reduce((last, number) => Math.max(last, number), Number(lastRow));
  if (column === colOf(lastColumn) && row === Number(lastRow)) return whole;
  return `${head}${firstColumn}${firstRow}:${letters(column)}${row}"`;
}

/**
 * Whether a cell of `sheet` (row and column counted from 0) is one an update may not write: one that holds a formula,
 * or one a merged cell covers (editXlsx refuses both). A kept edit's change there is reported rather than written
 *. No cell, when the file can't be read so; editXlsx then says why, when it is written.
 */
export function fixedCells(bytes: Uint8Array, sheet: string): (row: number, col: number) => boolean {
  const formulas = new Set<string>();
  let merges: Range[] = [];
  try {
    const zip = readZip(bytes);
    const xml = partText(zip, workbookSheetPart(zip, sheet)) ?? '';
    const grid = readXlsxGrid(xml);
    for (const [row, record] of grid.rows) {
      for (const [col, cell] of record.cells) {
        if (cell.formula) formulas.add(`${row - 1},${col}`);
      }
    }
    merges = grid.merges.map(span);
  } catch (error) {
    noted(error, 'reading the sheet cells');
    // not a package this can read
  }
  // a merge is checked as a range: one may cover a whole sheet
  return (row, col) => formulas.has(`${row},${col}`) || merges.some((merge) => hiddenByMerge(merge, col, row + 1));
}
