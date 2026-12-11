import { expect, it } from 'vitest';
import { batchesOf } from '../../src/backend/agentBatches';
import {
  oversizedChecklistErrors, recordOversizedUnit, type SourceLossLedger,
} from '../../src/backend/checklistLosses';
import { agreement, license } from './checklistKnownLossKit';

it('retrieves classified errors only for the exact deal and document', () => {
  const ledger: SourceLossLedger = new Map();
  const [unit] = batchesOf([{ dealId: 'd1', rec: agreement }], () => new Map(), 1);
  const first = new Error('First provider limit');
  const second = new Error('Second provider limit');
  recordOversizedUnit(unit, first, ledger);
  recordOversizedUnit(unit, second, ledger);

  expect(oversizedChecklistErrors(ledger, `d1/${agreement.docId}`)).toEqual(new Set([first, second]));
  expect(oversizedChecklistErrors(ledger, `d2/${agreement.docId}`)).toEqual(new Set());
  expect(oversizedChecklistErrors(ledger, `d1/${license.docId}`)).toEqual(new Set());
});
