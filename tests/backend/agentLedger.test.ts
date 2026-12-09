import { expect, test } from 'vitest';
import { RunLedger } from '../../src/backend/agentLedger';

test('keeps tool output in order and counts its original characters', () => {
  const ledger = new RunLedger();
  const results = Array.from({ length: 25 }, (_, index) => ` ${index.toString().padStart(2, '0')}\n`);
  for (const text of results) ledger.add('search', text);
  expect(ledger.entries.map((entry) => entry.text)).toEqual(results);
  expect(ledger.entries.map((entry) => entry.chars)).toEqual(Array(25).fill(4));
});
