// @vitest-environment node
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CsvCells } from '../../src/domain/csvCells';
import { parseCsv, parseCsvPaced } from '../../src/domain/sheets';
import { eachCsvCell } from '../../src/backend/csvFile';
import { nextTurn } from '../../src/backend/csvPacing';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});
const write = (name: string, bytes: Uint8Array | string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-'));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, name), bytes);
  return path.join(dir, name);
};
const cellsOf = async (at: string) => {
  const cells: string[] = [];
  await eachCsvCell(at, (cell) => cells.push(cell));
  return cells;
};

describe('a CSV read a piece at a time', () => {
  it('splits quotes, doubled quotes and line breaks as it always has, wherever the text is cut into pieces', () => {
    // the rows `parseCsv` gave before it ran on the same splitter as the file reader (checked over 200,000 texts)
    const text = 'a,"b ""quoted"", with a comma",c\r\n"two\r\nlines",,\n"x"';
    const rows = [['a', 'b "quoted", with a comma', 'c'], ['two\nlines', '', ''], ['x']];
    expect(parseCsv(text)).toEqual(rows);
    expect(parseCsv('"a""",b\r"c"')).toEqual([['a"', 'b'], ['c']]);
    expect(parseCsv('a,"b"', (field) => field.toUpperCase())).toEqual([['A', 'b']]);
    for (let cut = 0; cut <= text.length; cut++) {
      const got: string[][] = [];
      let row: string[] = [];
      const cells = new CsvCells(
        (cell) => row.push(cell),
        () => {
          got.push(row);
          row = [];
        },
      );
      cells.push(text.slice(0, cut));
      cells.push(text.slice(cut));
      cells.end();
      expect(got).toEqual(rows);
    }
  });

  it('reads a file larger than one piece, with a character that spans two pieces, in its own encoding', async () => {
    const row = 'ledger,é\n';
    const utf8 = write('big.csv', row.repeat(500_000));      // about 5 MB, and é is two bytes
    const cells = await cellsOf(utf8);
    expect(cells.length).toBe(1_000_000);
    expect(new Set(cells)).toEqual(new Set(['ledger', 'é']));
    const windows = write('win.csv', Buffer.from('Société,Crédit\n'.repeat(100_000), 'latin1'));
    expect(new Set(await cellsOf(windows))).toEqual(new Set(['Société', 'Crédit']));
    const mark = Buffer.from([0xff, 0xfe]);
    const utf16 = write('wide.csv', Buffer.concat([mark, Buffer.from('Société,Crédit\n', 'utf16le')]));
    expect(await cellsOf(utf16)).toEqual(['Société', 'Crédit']);
  });

  it('refuses a marked file that is not valid in its encoding, as decodeText does (#382)', async () => {
    const message = 'The file starts with a UTF-8 byte-order mark but is not valid UTF-8';
    const bom8 = Buffer.from([0xef, 0xbb, 0xbf]);
    const badUtf8 = write('bom-bad.csv', Buffer.concat([bom8, Buffer.from('Société,Crédit\n', 'latin1')]));
    await expect(cellsOf(badUtf8)).rejects.toThrow(message);
    const goodUtf8 = write('bom-ok.csv', Buffer.concat([bom8, Buffer.from('Société,Crédit\n')]));
    expect(await cellsOf(goodUtf8)).toEqual(['Société', 'Crédit']);
    const loneSurrogate = Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]);
    await expect(cellsOf(write('wide-bad.csv', loneSurrogate))).rejects.toThrow(
      'The file starts with a UTF-16LE byte-order mark but is not valid UTF-16LE',
    );
  });

  it('lets an error thrown by the cell callback through unchanged (#382)', async () => {
    const at = write('plain.csv', 'a,b\n');
    const failure = new TypeError('the caller failed');
    await expect(
      eachCsvCell(at, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it('holds only a piece of the file in memory, however large the file is', async () => {
    const at = write('huge.csv', 'ledger,entry\n'.repeat(8_000_000));      // about 104 MB
    global.gc?.();
    const before = process.memoryUsage().rss;
    let count = 0;
    await eachCsvCell(at, () => count++);
    expect(count).toBe(16_000_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(80 * 1024 * 1024);
  }, 120_000);
});

it.each([1, 2, 3, 5, 1024])('preserves CSV text with paced slices of %i code units', async (sliceSize) => {
  const text = 'a,b\r\n"two\r\nlines","say ""hi""",😀\r\n"unterminated';
  const options = { preserveLineBreaks: true };
  const expected = [['a', 'b'], ['two\r\nlines', 'say "hi"', '😀'], ['unterminated']];
  expect(parseCsv(text, undefined, options)).toEqual(expected);
  expect(await parseCsvPaced(text, sliceSize, nextTurn, undefined, options)).toEqual(expected);
});

it('rewrites only bare fields in a paced CSV parse (#444)', async () => {
  const text = '11/02/2026,"11/02/2026","two\r\nlines"\r\n12/01/2026,42,end';
  const bare = (field: string) => field.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$1-$2');
  const options = { preserveLineBreaks: true };
  const expected = [['2026-11-02', '11/02/2026', 'two\r\nlines'], ['2026-12-01', '42', 'end']];
  expect(parseCsv(text, bare, options)).toEqual(expected);
  expect(await parseCsvPaced(text, 5, nextTurn, bare, options)).toEqual(expected);
});
