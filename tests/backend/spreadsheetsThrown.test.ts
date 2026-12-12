// A converter that throws gives a failed result that keeps the thrown text after its lead-in (#1646).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/libreOfficeConverter';
import type { Converter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { logLayoutChanged } from '../../src/domain/qaLogLayout';
import { directXlsx, libreOfficeSheets } from '../../src/backend/spreadsheets';

const ZIP = new Uint8Array([0x50, 0x4b, 3, 4]);
const boom = async () => { throw new Error('boom'); };
const codec = () => libreOfficeSheets(Object.assign(boom, {
  id: 'stand-in', sheets: boom, workbook: boom, text: boom, document: boom,
}) as unknown as Converter);
type Outcome = { ok: boolean; error?: { kind: string; message: string } };
const refusal = (result: Outcome) => (result.ok ? null : result.error);

describe('the spreadsheet service when its converter throws', () => {
  it('reads a workbook as a refusal that names the thrown text', async () => {
    expect(refusal(await codec().read(ZIP, 'log.xlsx')))
      .toEqual({ kind: 'invalid', message: 'That file could not be read as a spreadsheet: boom' });
  });

  it('writes a workbook as a failure that names the thrown text', async () => {
    expect(refusal(await codec().write('Q&A log', [['One']])))
      .toEqual({ kind: 'failed', message: 'Couldn’t build the workbook: boom' });
  });

  it('reads a Word file as a refusal that names the thrown text', async () => {
    expect(refusal(await codec().text!(ZIP, 'list.docx')))
      .toEqual({ kind: 'invalid', message: 'That file could not be read: boom' });
  });

  it('reads a PDF as a refusal that names the reader’s own text', async () => {
    const result = refusal(await codec().text!(new Uint8Array([1, 2, 3]), 'list.pdf'));
    expect(result?.kind).toBe('invalid');
    expect(result?.message).toMatch(/^That PDF could not be read: .+/);
  });

  it('makes the deal memo as a failure that names the thrown text', async () => {
    expect(refusal(await codec().document!('<x/>')))
      .toEqual({ kind: 'failed', message: 'Couldn’t make the deal memo: boom' });
  });
});

describe('explicit spreadsheet tabs', () => {
  const converter: Converter = Object.assign(async () => '', {
    id: 'stand-in',
    sheets: async () => [
      { name: 'Other', grid: [['Question'], ['Not the selected tab']] },
      { name: 'Empty', grid: [] },
    ],
  });
  const reader = libreOfficeSheets(converter);

  it('reports a missing workbook tab separately from an existing, empty one', async () => {
    expect(refusal(await reader.read(ZIP, 'log.xlsx', { sheet: 'Missing' }))).toEqual({
      kind: 'notFound', message: 'The requested sheet does not exist.',
    });
    expect(refusal(await reader.read(ZIP, 'log.xlsx', { sheet: 'Empty' }))).toEqual({
      kind: 'invalid', message: 'The file has no rows',
    });
  });

  it('asks for remapping when the linked workbook tab is missing', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-tab-'));
    const file = 'log.xlsx';
    try {
      fs.writeFileSync(path.join(folder, file), ZIP);
      const result = await nodeQaLogs({ convert: converter }).read({ folder, file }, {
        sheet: 'Missing', headerRow: 1, layout: { headers: [{ label: 'Question', column: 0 }], mapping: { text: 0 } },
      });
      expect(result).toEqual({ ok: false, error: logLayoutChanged() });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

it.each([
  ['list.docx', 'PK,Question'],
  ['list.doc', '\xd0\xcf ordinary text'],
])('rejects a checklist named %s with only a partial package signature', async (name, text) => {
  const bytes = Buffer.from(text, 'latin1');
  expect(refusal(await codec().text!(bytes, name))).toEqual({
    kind: 'invalid', message: 'That file could not be read',
  });
});

it('refuses a workbook with only a partial package signature', async () => {
  expect(refusal(await codec().read(Buffer.from('PK,Question'), 'log.xlsx'))).toEqual({
    kind: 'invalid', message: 'That file could not be read as a spreadsheet',
  });
});

it('does not send a PK text file to the direct Excel editor', () => {
  expect(directXlsx('.xlsx', Buffer.from('PK,Question'))).toBe(false);
});

it.each([
  'tests/fixtures/excel-1900.xlsx',
  'tests/backend/fixtures/SheetFormatting.xls',
])('refuses a genuine workbook with a CSV name (%s)', async (fixture) => {
  const bytes = fs.readFileSync(fixture);
  expect(refusal(await codec().read(bytes, 'log.csv'))).toMatchObject({
    kind: 'invalid', message: expect.stringContaining('workbook saved with a .csv name'),
  });
});

it('refuses a legacy Word file with only the first half of its compound signature', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-signature-'));
  const file = path.join(dir, 'list.doc');
  try {
    fs.writeFileSync(file, Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0));
    const converter = libreOfficeConverter({ soffice: path.join(dir, 'unused'), profile: path.join(dir, 'profile') });
    await expect(converter.changes!(file)).rejects.toThrow('the file is not what its name says');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
