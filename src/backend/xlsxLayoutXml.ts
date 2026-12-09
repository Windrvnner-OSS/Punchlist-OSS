import { inNamespace, SPREADSHEET } from './ooxmlNames';
import { readXml, type XmlNode } from './xmlStream';

// Worksheet previews need structure, but not formula bodies or cell text (#426).
const RECORDS: Record<string, ReadonlySet<string>> = {
  worksheet: new Set(['sheetFormatPr', 'cols', 'sheetData', 'mergeCells']),
  cols: new Set(['col']),
  sheetData: new Set(['row']),
  row: new Set(['c']),
  c: new Set(['v', 'is', 'f']),
  mergeCells: new Set(['mergeCell']),
};

export function worksheetLayoutXml(xml: string): XmlNode {
  const stack: (XmlNode | undefined)[] = [];
  let root: XmlNode | undefined;
  readXml(xml, {
    open: (tag) => {
      const parent = stack.at(-1);
      const spreadsheet = inNamespace(tag.uri, SPREADSHEET);
      if (stack.length === 0 && (!spreadsheet || tag.local !== 'worksheet')) {
        throw new Error('Unknown worksheet root');
      }
      const keep = spreadsheet && (stack.length === 0 || parent && RECORDS[parent.tag.local]?.has(tag.local));
      const node = keep ? { tag, children: [], text: '' } : undefined;
      if (node && parent) parent.children.push(node);
      if (node && stack.length === 0) root = node;
      stack.push(node);
    },
    close: () => stack.pop(),
  });
  if (!root) throw new Error('The worksheet has no root');
  return root;
}
