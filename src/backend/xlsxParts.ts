import { partText, type ZipPackage } from './zipParts';

export const unescapeXml = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
export const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
/** a tag's opening, up to (not including) its closing `>` or `/>` */
export const openingOf = (tag: string) => /^<[^>]*?(?=\/?>)/.exec(tag)![0];
export const colOf = (ref: string) => {
  const columnLetters = [...(/^[A-Z]+/.exec(ref)?.[0] ?? 'A')];
  return columnLetters.reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
};

/** where a part named in a .rels file lives in the package */
function resolve(from: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/').slice(0, -1);
  for (const step of target.split('/')) {
    if (step === '..') parts.pop();
    else if (step !== '.') parts.push(step);
  }
  return parts.join('/');
}
const relsOf = (part: string) => {
  const slash = part.lastIndexOf('/');
  return `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`;
};
/** the targets of a part's relationships, by id */
export function rels(zip: ZipPackage, part: string): Map<string, { type: string; target: string }> {
  const out = new Map<string, { type: string; target: string }>();
  for (const m of (partText(zip, relsOf(part)) ?? '').matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (!id || !target || attr(m[0], 'TargetMode') === 'External') continue;
    out.set(id, { type: attr(m[0], 'Type') ?? '', target: resolve(part, unescapeXml(target)) });
  }
  return out;
}

/** whether two sheet names are one sheet: Excel does not tell names apart by their capitals */
export const sameSheetName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const WORKBOOK = 'xl/workbook.xml';

/** Read element records in document order, including any nested records of a different name. */
export function tags(xml: string, name: string): string[] {
  const pattern = new RegExp(`<((?:\\w+:)?${name})(?=[\\s/>])[^>]*?(?:/>|>[\\s\\S]*?</\\1\\s*>)`, 'g');
  return Array.from(xml.matchAll(pattern), (match) => match[0]);
}

export const numberAttr = (tag: string, name: string) => {
  const value = attr(tag, name);
  return value === undefined ? undefined : Number(value);
};

export const enabled = (value?: string) => value === '1' || value === 'true';

function workbookSheets(zip: ZipPackage) {
  const workbook = partText(zip, WORKBOOK);
  if (workbook === null) throw new Error('the file has no workbook');
  const links = rels(zip, WORKBOOK);
  return tags(workbook, 'sheet').map((tag) => {
    const id = /\sr:id="([^"]*)"/.exec(tag)?.[1] ?? /\s\w+:id="([^"]*)"/.exec(tag)?.[1];
    const name = unescapeXml(attr(tag, 'name') ?? '');
    return { name, target: id ? links.get(id)?.target : undefined };
  });
}

export function sheetNames(zip: ZipPackage): string[] {
  return workbookSheets(zip).map(({ name }) => name);
}

export function workbookSheetPart(zip: ZipPackage, sheet: string): string {
  const target = workbookSheets(zip).find(({ name, target }) => target && sameSheetName(name, sheet))?.target;
  if (target) return target;
  throw new Error(`the file has no sheet named ${sheet}`);
}

export function workbookPartText(zip: ZipPackage, type: string): string {
  const part = [...rels(zip, WORKBOOK).values()].find((link) => link.type.endsWith(`/${type}`));
  return (part && partText(zip, part.target)) ?? '';
}

export function readCellFormats(
  zip: ZipPackage, xml = workbookPartText(zip, 'styles'),
): { customFormats: Map<number, string>; cellXfs: string[] } {
  const customFormats = new Map(tags(xml, 'numFmt').map((tag) => [
    Number(attr(tag, 'numFmtId')),
    unescapeXml(attr(tag, 'formatCode') ?? ''),
  ]));
  const cellXfs = tags(tags(xml, 'cellXfs')[0] ?? '', 'xf');
  return { customFormats, cellXfs };
}
