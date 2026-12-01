// A converter that throws gives a failed result that keeps the thrown text after its lead-in (#1646).
import { describe, expect, it } from 'vitest';
import type { Converter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';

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
