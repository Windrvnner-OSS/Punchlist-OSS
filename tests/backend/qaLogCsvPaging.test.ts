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

vi.setConfig(processDeadlines('testTimeout'));

it('paces CSV log verification and preserves the plain parser grid (#444)', async () => {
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
    const saved = await nodeQaLogs({}).save({ folder, file, sheet, steps: [], stamp: sha256(bytes) });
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
