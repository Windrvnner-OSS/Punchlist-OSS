import { describe, it, expect } from 'vitest';
import { CsvCells } from '../../src/domain/csvCells';
import { parseCsv } from '../../src/domain/sheets';

describe('the CSV reader reads a quote as a quote only at the start of a field', () => {
  it('keeps a quote inside a bare field as written', () => {
    expect(parseCsv('size,12"x14",note\n')).toEqual([['size', '12"x14"', 'note']]);
  });

  it('keeps a bare field that ends in a quote, with its comma and next row intact', () => {
    expect(parseCsv('a,5",c\nd,e,f\n')).toEqual([['a', '5"', 'c'], ['d', 'e', 'f']]);
  });

  it('still reads a quoted field with doubled quotes, commas and line breaks', () => {
    expect(parseCsv('"say ""hi"", ok","two\nlines",x\n')).toEqual([['say "hi", ok', 'two\nlines', 'x']]);
  });

  it('reads a doubled quote, an empty quoted cell and a quote after a closing quote', () => {
    expect(parseCsv('"a""b",,"",""\n')).toEqual([['a"b', '', '', '']]);
    expect(parseCsv('"say ""hi"""\n')).toEqual([['say "hi"']]);
  });

  it('keeps a quote after a space as text', () => {
    expect(parseCsv('a "b",c\n')).toEqual([['a "b"', 'c']]);
  });

  it('keeps a last cell that is only an empty quoted cell when the file ends without a line break', () => {
    expect(parseCsv('a\n""')).toEqual([['a'], ['']]);
    expect(parseCsv('""')).toEqual([['']]);
  });

  it('reads the same rows when the text arrives a piece at a time', () => {
    const text = 'a,5",c\r\n"x ""y"", z","two\nlines",\n12"x14",""';
    const whole = parseCsv(text);
    const rows: string[][] = [];
    let row: string[] = [];
    const cells = new CsvCells(
      (cell) => row.push(cell),
      () => {
        rows.push(row);
        row = [];
      },
    );
    for (const piece of text) cells.push(piece);
    cells.end();
    expect(rows).toEqual(whole);
  });

  it('keeps the rows apart when a CR-ended row is followed by a quoted cell ending in a line feed', () => {
    expect(parseCsv('a\r"b"\nc\n')).toEqual([['a'], ['b'], ['c']]);
  });
});
