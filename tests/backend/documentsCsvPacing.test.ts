import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { it, expect, vi } from 'vitest';
import * as textEncoding from '../../src/domain/textEncoding';
import { room, put, pc, indexAll, idOf, val } from './docsKit';
import { observeImmediateTurns } from './immediateTurns';

// Real-disk tests can exceed Vitest's default on a loaded CI shard.
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it('lets the event loop run while opening a cited cell in a large CSV (#444)', async () => {
  const { root, vdr } = room();
  const columns = [
    '2026-03-14', 'Senior term loan', 'Principal', '00125000', 'USD', 'Drawdown', 'New York',
    'Current', 'Quarterly', 'Accrued interest', 'Fixed', '4.25', 'North America', 'Facility A',
    'Secured', '2028-03-14', 'Treasury', 'Approved', 'Reconciled', 'Complete',
  ];
  const row = columns.join(',') + '\r\n';
  const citedRow = row.replace('00125000', '"00175000"');
  const name = 'Loan ledger.csv';
  const csv = row.repeat(69_999) + citedRow + row.repeat(15_000);
  put(vdr, name, csv);
  const a = pc(root, 'office');
  await indexAll(a, vdr);

  // Start counting after the read and decode so disk I/O cannot satisfy the assertion.
  let turns: ReturnType<typeof observeImmediateTurns> | undefined;
  const decodeText = textEncoding.decodeText;
  const decoding = vi.spyOn(textEncoding, 'decodeText').mockImplementation((bytes) => {
    const text = decodeText(bytes);
    turns = observeImmediateTurns(10);
    return text;
  });
  const result = await a.docs.page('d1', { doc: name, docId: idOf(csv) }, 'Sheet1!D70000')
    .finally(() => decoding.mockRestore());
  const turnsBeforePage = turns?.count() ?? 0;
  await turns?.done;
  const page = val(result);

  expect(page).toMatchObject({ kind: 'sheet', cell: 'D70000' });
  expect(page.kind === 'sheet' && page.rows.find(({ r }) => r === 70_000)?.cells[3]).toBe('00175000');
  expect(turnsBeforePage).toBeGreaterThanOrEqual(10);
}, processTimeout);
