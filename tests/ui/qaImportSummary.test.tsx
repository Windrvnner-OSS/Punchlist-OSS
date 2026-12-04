// @vitest-environment jsdom
import { expect, it } from 'vitest';
import './keptTextSession';
import { importSummary } from '../../src/ui/qaImportForm';

type Plan = Parameters<typeof importSummary>[0];

// #1739: A row on a question in two versions is left as it is, and the summary says how many rows wait.
it('names the rows that wait on a conflict in the import summary', () => {
  const plan = { total: 2376, preview: { created: 1, updated: 2274, restored: 0, waiting: 101 } } as Plan;
  expect(importSummary(plan)).toEqual([
    'Import 2,376 questions', '1 new', '2,274 existing will change', '101 waiting on a conflict',
  ]);
});

it('adds nothing when no row waits', () => {
  const plan = { total: 3, preview: { created: 1, updated: 2, restored: 0 } } as Plan;
  expect(importSummary(plan)).toEqual(['Import 3 questions', '1 new', '2 existing will change']);
});
