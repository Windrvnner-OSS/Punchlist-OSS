// A sheet is found by its name the way Excel finds it, in any capitals, wherever the app looks one up: the sheet an
// edit is written to, and the formulas that refer to it. 2,000 rows.
import { describe, it, expect } from 'vitest';
import zlib from 'node:zlib';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { partText, readZip } from '../../src/backend/zipParts';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageNs = 'http://schemas.openxmlformats.org/package/2006';

/** the local header of a stored part */
function localHeader(name: Buffer, data: Buffer): Buffer {
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt32LE(zlib.crc32(data), 14);
  head.writeUInt32LE(data.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(name.length, 26);
  return head;
}

/** the central directory entry of a stored part that starts at `at` */
function directoryEntry(name: Buffer, data: Buffer, at: number): Buffer {
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt32LE(zlib.crc32(data), 16);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(name.length, 28);
  entry.writeUInt32LE(at, 42);
  return entry;
}

/** a zip of stored parts, written by hand */
function zipOf(parts: Record<string, string>): Uint8Array {
  const out: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [path, text] of Object.entries(parts)) {
    const data = Buffer.from(text, 'utf8');
    const name = Buffer.from(path);
    out.push(localHeader(name, data), name, data);
    directory.push(directoryEntry(name, data, at), name);
    at += 30 + name.length + data.length;
  }
  const count = Object.keys(parts).length;
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...out, central, end]));
}

const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const row = (k: number) => `<row r="${k + 1}">${cell(`A${k + 1}`, `Question ${k}`)}</row>`;
const rows = (n: number) => Array.from({ length: n }, (_, k) => row(k)).join('');
const xmlType = '<Default Extension="xml" ContentType="application/xml"/>';
const types = `<Types xmlns="${packageNs}/content-types">${xmlType}</Types>`;
const sheetsOf = (name: string) => `<sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets>`;
const relationship = `<Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>`;
const book = (sheetName: string, n: number) => zipOf({
  '[Content_Types].xml': types,
  'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rel}">${sheetsOf(sheetName)}</workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNs}/relationships">${relationship}</Relationships>`,
  'xl/worksheets/sheet1.xml': `<worksheet xmlns="${main}"><sheetData>${rows(n)}</sheetData></worksheet>`,
});

describe('finding a sheet by its name', () => {
  it('writes to the sheet named in other capitals, as Excel treats the names', () => {
    const step = { kind: 'cell' as const, row: 1500, col: 1, value: 'Answered' };
    const edited = editXlsx(book('Q&amp;A Log', 2000), 'q&a log', [step]);
    expect(partText(readZip(edited), 'xl/worksheets/sheet1.xml')).toContain('Answered');
  });

  it('still says so when no sheet has the name in any capitals', () => {
    const step = { kind: 'cell' as const, row: 2, col: 1, value: 'x' };
    expect(() => editXlsx(book('Log', 10), 'Other', [step])).toThrow('the file has no sheet named Other');
  });
});
