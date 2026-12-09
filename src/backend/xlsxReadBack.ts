import { createHash } from 'node:crypto';
import { decodeCellText } from '../domain/cellText';
import { inNamespace, SPREADSHEET } from './ooxmlNames';
import { WORKBOOK_PART } from './ooxmlPackage';
import { workbookRelationships } from './xlsxParts';
import { readXml, xmlAttribute } from './xmlStream';
import { partText, readZip, type ZipPackage } from './zipParts';

interface StringRecord {
  key: string;
  type: string;
  text: string;
  value: string;
}

function stringRecords(xml: string, container: 'c' | 'si', wanted: ReadonlySet<string>) {
  const records = new Map<string, StringRecord>();
  const stack: string[] = [];
  let index = 0;
  let record: StringRecord | undefined;
  let run: string | undefined;
  readXml(xml, {
    open: (tag) => {
      const local = inNamespace(tag.uri, SPREADSHEET) ? tag.local : '';
      const parent = stack.at(-1);
      stack.push(local);
      if (record && local === 't' && (parent === 'r' || parent === 'si' || parent === 'is')) run = '';
      if (local !== container) return;
      const key = container === 'si' ? String(index++) : xmlAttribute(tag, '', 'r') ?? '';
      if (!wanted.has(key)) return;
      record = { key, type: xmlAttribute(tag, '', 't') ?? '', text: '', value: '' };
    },
    text: (text) => {
      if (!record) return;
      const local = stack.at(-1);
      const parent = stack.at(-2);
      if (local === 't' && run !== undefined) run += text;
      if (local === 'v' && parent === 'c') record.value += text;
    },
    close: () => {
      const local = stack.pop();
      if (local === 't' && record && run !== undefined) {
        record.text += decodeCellText(run);
        run = undefined;
      }
      if (local !== container || !record) return;
      records.set(record.key, record);
      record = undefined;
    },
  });
  return records;
}

function sharedStrings(zip: ZipPackage, wanted: Set<string>) {
  if (!wanted.size) return new Map<string, StringRecord>();
  const links = workbookRelationships(zip, WORKBOOK_PART);
  const part = [...links.values()].find(({ type }) => type === 'sharedStrings');
  const xml = part && partText(zip, part.target);
  if (!xml) throw new Error('The workbook has no shared strings part');
  return stringRecords(xml, 'si', wanted);
}

/** Read only the addressed cells and the shared strings they refer to (#1152). */
export function xlsxCells(bytes: Uint8Array, sheet: string, wanted: ReadonlySet<string>): Map<string, string> {
  const zip = readZip(bytes);
  const xml = partText(zip, sheet);
  if (xml === null) throw new Error(`The workbook has no part ${sheet}`);
  const cells = stringRecords(xml, 'c', wanted);
  const shared = sharedStrings(zip, new Set([...cells.values()].filter(({ type }) => type === 's').map(c => c.value)));
  return new Map([...cells].map(([key, { type, value, text }]) => {
    if (type === 'inlineStr') return [key, text];
    if (type !== 's') return [key, value];
    const entry = shared.get(value);
    if (!entry) throw new Error(`Cell ${key} points to a missing shared string ${value}`);
    return [key, entry.text];
  }));
}

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Check the serialized cells and compressed bytes of every part not edited (#1152). */
export function verifyXlsxEdit(
  original: ZipPackage, bytes: Uint8Array, changed: ReadonlySet<string>, sheet: string, wanted: Map<string, string>,
) {
  const after = new Map(readZip(bytes).entries.map((entry) => [entry.name, entry]));
  if (after.size !== original.entries.length) throw new Error('The workbook parts changed');
  for (const entry of original.entries) {
    if (changed.has(entry.name)) continue;
    const found = after.get(entry.name);
    if (!found || hash(found.data) !== hash(entry.data)) throw new Error(`Workbook part ${entry.name} changed`);
  }
  const cells = xlsxCells(bytes, sheet, new Set(wanted.keys()));
  for (const [ref, value] of wanted) {
    if (cells.get(ref) !== value) throw new Error(`Cell ${ref} did not read back as written`);
  }
}
