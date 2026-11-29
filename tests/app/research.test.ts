// What an answer's research label shows: a run in progress always does; an answer only when it took steps.
import { it, expect } from 'vitest';
import { showsResearchLabel } from '../../src/app/research';

const step = { kind: 'search' as const, text: 'Searched documents for “lock-up”', result: '', done: true };

it('shows the label while working, and once answered only when there are steps', () => {
  expect(showsResearchLabel({ steps: [], ms: 900 }, true)).toBe(true);
  expect(showsResearchLabel(undefined, true)).toBe(true);
  expect(showsResearchLabel({ steps: [], ms: 900 })).toBe(false);
  expect(showsResearchLabel(undefined)).toBe(false);
  expect(showsResearchLabel({ steps: [step], ms: 900 })).toBe(true);
});
