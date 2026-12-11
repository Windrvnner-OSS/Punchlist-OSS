import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// An .xlsx whose sheet unpacks past limits.unzippedMB is refused when a Q&A log is updated, and written when it fits.
import { describe, it, expect, vi } from 'vitest';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { partText, readZip, UnzipTooLarge, writeZip } from '../../src/backend/zipParts';
import { deflatedZip } from './zipFixture';

vi.setConfig(processDeadlines('testTimeout'));

const setting = vi.hoisted(() => ({ megabytes: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get unzippedMB() { return setting.megabytes; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const row = (number: number) => `<row r="${number}">${cell(`A${number}`, 'a question asked')}</row>`;
const rows = Array.from({ length: 30_000 }, (_, i) => row(i + 1));

/** a one-sheet workbook whose sheet part unpacks to about 1.5 MB */
const workbook = (sheetRows = rows) => deflatedZip({
  'xl/workbook.xml': Buffer.from(
    `<workbook xmlns="${main}" xmlns:r="${rel}">`
    + '<sheets><sheet name="Log" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': Buffer.from(
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
  'custom/opaque.bin': Buffer.from([0, 255, 127]),
  'xl/worksheets/sheet1.xml': Buffer.from(
    `<worksheet xmlns="${main}"><sheetData>${sheetRows.join('')}</sheetData></worksheet>`),
});
const add = [{ kind: 'cell' as const, row: 30_001, col: 0, value: 'one more' }];

describe('editing a log whose sheet is huge once unpacked', () => {
  it('refuses it over the limit, and writes it once the limit allows', () => {
    setting.megabytes = 1;
    expect(() => editXlsx(workbook(), 'Log', add)).toThrow(UnzipTooLarge);
    setting.megabytes = 100;
    expect(editXlsx(workbook(), 'Log', add).length).toBeGreaterThan(0);
  });
});

it('edits the selected sheet without unpacking or changing an unrelated unknown member', () => {
  const original = readZip(workbook([row(1)]));
  const opaque = original.entries.find(({ name }) => name === 'custom/opaque.bin')!;
  opaque.method = 99;

  const edited = editXlsx(writeZip(original), 'Log', [{ kind: 'cell', row: 0, col: 0, value: 'updated' }]);
  const updated = readZip(edited);
  expect(partText(updated, 'xl/worksheets/sheet1.xml')).toContain('updated');
  expect(updated.entries.filter(({ name }) => name !== 'xl/worksheets/sheet1.xml'))
    .toEqual(original.entries.filter(({ name }) => name !== 'xl/worksheets/sheet1.xml'));
});
