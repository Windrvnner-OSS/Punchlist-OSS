// @vitest-environment node
import { processTimeout } from '../deadlines';
import { expectOk } from '../expectOk';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/backend/qaLogFolder';
import * as sheets from '../../src/domain/sheets';
import * as textEncoding from '../../src/domain/textEncoding';
import { observeImmediateTurns } from './immediateTurns';
import type { Converter } from '../../src/backend/convert';
import { libreOfficeConverter } from '../../src/backend/convert';
import { hasOffice, soffice } from './officePrerequisites';

vi.setConfig(processDeadlines('testTimeout'));

/**
 * A CSV update is saved as a workbook (see qaLogCsvToWorkbook.test.ts for the real LibreOffice round trip). Converting
 * 85,000 rows would take LibreOffice minutes, so this stand-in builds a tiny real workbook once and hands it back as
 * the written one, and reads the written workbook back as the plain parser's grid. What stays real is the code under
 * test: the paced CSV decode and parse of the log, the update made in memory, the export document, and the check
 * that the grid read back is the grid read from the CSV.
 */
function workbookStandIn(workbook: Uint8Array, readBack: () => sheets.Sheet[]): Converter {
  const sheetsOf = async () => readBack();
  return Object.assign(() => Promise.reject(new Error('not used')), {
    id: 'stand-in', workbook: async () => workbook.slice(), sheets: sheetsOf,
  });
}

it.skipIf(!hasOffice)('paces CSV log verification and preserves the plain parser grid (#444)', async () => {
  const row = [
    '"Senior term loan, ""Facility A"""', '"First line\r\nSecond line"', 'USD', 'Treasury',
    'Approved', 'Accrued interest', 'Fixed', '4.25', 'New York', 'Quarterly', 'Current', 'Secured',
    '03/14/2028', 'Principal', 'Reconciled', 'Complete', 'North America', 'Drawdown', '',
  ].join(',');
  const csv = Array.from({ length: 85_000 }, (_, index) => `${index + 100_000},${row}`).join('\r\n');
  const bytes = Buffer.from(csv);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-csv-'));
  const file = 'Log.csv';
  fs.writeFileSync(path.join(folder, file), bytes);

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-paging-lo-'));
  const real = libreOfficeConverter({ soffice, profile });
  const tiny = await real.workbook!(sheets.exportDocument(sheets.CSV_SHEET, [['a']]));
  const expectedGrid = sheets.parseCsv(csv, undefined, { preserveLineBreaks: true });
  const converter = workbookStandIn(tiny, () => [{ name: sheets.CSV_SHEET, grid: expectedGrid }]);
  const observations: ReturnType<typeof observeImmediateTurns>[] = [];
  const decodeText = textEncoding.decodeText;
  // Start after decoding so file I/O alone cannot pass the pacing assertion.
  const decoding = vi.spyOn(textEncoding, 'decodeText').mockImplementation((input) => {
    const text = decodeText(input);
    observations.push(observeImmediateTurns(10));
    return text;
  });
  const checked = vi.spyOn(sheets, 'writtenAsMeant');
  try {
    const sheet = sheets.CSV_SHEET;
    const logs = nodeQaLogs({ convert: converter });
    const saved = await logs.save({ folder, file, sheet, steps: [], stamp: sha256(bytes) });
    const turns = observations.at(-1)?.count();
    expectOk(saved);
    expect(turns).toBeGreaterThanOrEqual(10);
    const [before, after] = checked.mock.calls[0];
    const expected = sheets.parseCsv(csv, undefined, { preserveLineBreaks: true });
    expect(expected).toHaveLength(85_000);
    expect(expected[0]).toHaveLength(20);
    assert.deepStrictEqual(before, [{ name: sheet, grid: expected }]);
    assert.deepStrictEqual(after, before);
  } finally {
    checked.mockRestore();
    decoding.mockRestore();
    await Promise.all(observations.map(({ done }) => done));
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, processTimeout);
