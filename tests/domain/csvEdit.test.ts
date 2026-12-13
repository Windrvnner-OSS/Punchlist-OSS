// @vitest-environment node
// Writing into a CSV log: only the lines written into change, in the file's own quoting, line endings and encoding.
import { describe, it, expect } from 'vitest';
import { editCsv } from '../../src/domain/csvEdit';
import { encodeLike } from '../../src/domain/sheets';
import { decodeText } from '../../src/domain/textEncoding';

const LOG = 'No.,Question,Response\r\n1,"What is the DSCR, minimum?",1.20x\r\n2,Who is the EPC contractor?,\r\n';

describe('writing into a CSV log', () => {
  it('fills a cell and adds a row, leaving every other line exactly as it was', () => {
    expect(
      editCsv(LOG, [
        { kind: 'cell', row: 2, col: 2, value: 'Fabrikam, under a "fixed" price\nsee Q1' },
        { kind: 'rows', after: 2, count: 1 },
        { kind: 'cell', row: 3, col: 0, value: 3 },
        { kind: 'cell', row: 3, col: 1, value: 'Tax equity?' },
      ]),
    ).toBe(
      'No.,Question,Response\r\n1,"What is the DSCR, minimum?",1.20x\r\n' +
        '2,Who is the EPC contractor?,"Fabrikam, under a ""fixed"" price\nsee Q1"\r\n3,Tax equity?,\r\n',
    );
  });
  it('keeps a file that quotes every field quoting, and its own line endings, and gives a last line with none one', () => {
    expect(editCsv('"No.","Question"\n"1","DSCR?"', [{ kind: 'rows', after: 1, count: 1 }, { kind: 'cell', row: 2, col: 0, value: 2 }, { kind: 'cell', row: 2, col: 1, value: 'EPC?' }])).toBe('"No.","Question"\n"1","DSCR?"\n"2","EPC?"\n');
  });
  it('will not add rows over lines that have something in them', () => {
    expect(() => editCsv(LOG, [{ kind: 'rows', after: 1, count: 1 }])).toThrow('row 3 of the file is not empty');
  });
});

describe('a text file written back in its own encoding', () => {
  for (const [name, bytes] of [
    ['UTF-8 with a mark', [0xef, 0xbb, 0xbf, 0x61, 0x2c, 0xc3, 0xa9]], ['UTF-8', [0x61, 0x2c, 0xc3, 0xa9]], ['Windows-1252', [0x61, 0x2c, 0xe9, 0x80]],
    ['UTF-16 with a mark', [0xff, 0xfe, 0x61, 0, 0x2c, 0, 0xe9, 0]], ['UTF-16 big-endian with a mark', [0xfe, 0xff, 0, 0x61, 0, 0x2c, 0, 0xe9]],
  ] as const) it(`keeps ${name}`, () => {
    const like = new Uint8Array(bytes); const text = decodeText(like);
    expect([...encodeLike(text, like)]).toEqual([...bytes]);
    expect(decodeText(encodeLike(`${text},Ü`, like))).toBe(`${text},Ü`);
  });
  it('says so when a character has no place in Windows-1252', () => {
    expect(() => encodeLike('漢', new Uint8Array([0x61, 0xe9]))).toThrow('can’t be written');
  });
});

// Edge cases
describe('a CSV log, awkwardly written', () => {
  it('keeps the quoting of the other fields of a line it writes', () => {
    expect(editCsv('No.,Question,Response\r\n"1","DSCR?",\r\n', [{ kind: 'cell', row: 1, col: 2, value: 'x' }])).toBe('No.,Question,Response\r\n"1","DSCR?",x\r\n');
  });
  it('writes text Excel would run as a formula exactly as given (#1107)', () => {
    const given = ['-5% vs plan', '=HYPERLINK("x")', '@sum', '+ see note', '-5%'];
    const steps = given.map((value, i) => ({ kind: 'cell' as const, row: i + 1, col: 2, value }));
    const out = editCsv('No.,Question,Response\r\n1,Q1,\r\n2,Q2,\r\n3,Q3,\r\n4,Q4,\r\n5,Q5,\r\n', steps);
    const written = ['-5% vs plan', '"=HYPERLINK(""x"")"', '@sum', '+ see note', '-5%'];
    expect(out).toBe(`No.,Question,Response\r\n${written.map((v, i) => `${i + 1},Q${i + 1},${v}\r\n`).join('')}`);
  });
  it('refuses a file whose UTF-8 mark is followed by bytes that are not UTF-8', () => {
    expect(() => decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x31, 0x2c, 0xe9]))).toThrow('not valid UTF-8');
  });
  it('names the character a Windows-1252 file can\'t hold', () => {
    expect(() => encodeLike('a,≥1.20x', new Uint8Array([0x61, 0xe9]))).toThrow(/“≥”/);
  });
});

it('retains 1,100,000 records and uses the width of the last one', () => {
  const records = 'open\n'.repeat(1_099_999) + 'closed,reviewed\n';
  expect(editCsv(records, [{ kind: 'rows', after: 1_099_999, count: 1 }])).toBe(records + ',\n');
});

it('adds 1,100,000 independent rows in order', () => {
  const text = editCsv('Question,Response\n', [
    { kind: 'rows', after: 0, count: 1_100_000 },
    { kind: 'cell', row: 1, col: 1, value: 'first' },
    { kind: 'cell', row: 1_100_000, col: 0, value: 'last' },
  ]);
  expect(text).toBe('Question,Response\n,first\n' + ',\n'.repeat(1_099_998) + 'last,\n');
});

it('keeps quoted and unquoted empty fields in a mixed row with quoted ends', () => {
  const text = '"No.","Question","Blank","Other","Response"\r\n"1","Two\r\nlines",,"",""';
  const steps = [{ kind: 'cell' as const, row: 1, col: 1, value: 'New question' }];
  expect(editCsv(text, steps)).toBe(
    '"No.","Question","Blank","Other","Response"\r\n"1",New question,,"",""',
  );
});

it('keeps the original spelling when a write supplies the existing cell value', () => {
  const text = 'No.,Question,Response\n1,"Already quoted",""\n';
  expect(editCsv(text, [
    { kind: 'cell', row: 1, col: 1, value: 'Already quoted' },
    { kind: 'cell', row: 1, col: 2, value: '' },
  ])).toBe(text);
});

it('keeps empty field quoting and line endings when filling a blank tail row', () => {
  const text = 'No.,Question,Response\r\n"","",""\n';
  expect(editCsv(text, [
    { kind: 'rows', after: 0, count: 1 },
    { kind: 'cell', row: 1, col: 1, value: 'Tax equity?' },
  ])).toBe('No.,Question,Response\r\n"",Tax equity?,""\n');
});

describe('writing into a CSV log whose fields hold bare quotes', () => {
  it('changes only the one cell asked for in a 2,000-row log, every other byte staying as it was', () => {
    const rows = Array.from({ length: 2000 }, (_, n) => `${n + 1},Pipe 5" run ${n + 1},"multi,\nline",x`);
    const lines = ['No.,Question,Notes,Response', ...rows];
    const out = editCsv(`${lines.join('\r\n')}\r\n`, [{ kind: 'cell', row: 1500, col: 3, value: 'done' }]);
    const expected = [...lines];
    expected[1500] = '1500,Pipe 5" run 1500,"multi,\nline",done';
    expect(out).toBe(`${expected.join('\r\n')}\r\n`);
  });
});
