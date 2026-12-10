import { processTimeout } from '../deadlines';

// Vitest copies enumerable config keys on setConfig, including symbols.
export const processBudgetKeys = Symbol.for('punchlist.test.processBudgetKeys');
type DeadlineKey = 'testTimeout' | 'hookTimeout';

/** Set only the file-wide process budgets that this test actually needs. */
export function processDeadlines(...keys: DeadlineKey[]): Partial<Record<DeadlineKey, number>> {
  const config: Partial<Record<DeadlineKey, number>> & { [processBudgetKeys]: DeadlineKey[] } = {
    ...Object.fromEntries(keys.map((key) => [key, processTimeout])),
    [processBudgetKeys]: keys,
  };
  return config;
}
