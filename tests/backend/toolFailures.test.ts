// @vitest-environment node
// The tool loop stops after the same tool call has failed twice: a call is the same when its tool and its
// arguments are, whatever notes the model wrote beside it.
import { expect, it } from 'vitest';
import { ToolFailures } from '../../src/backend/agentFailures';

it('trips on the second refusal of the same call, not the first', () => {
  const failures = new ToolFailures();
  expect(failures.refused('search', { query: 'lock-up', page: 1 })).toBe(false);
  expect(failures.tripped).toBe(false);
  expect(failures.refused('search', { query: 'lock-up', page: 1 })).toBe(true);
  expect(failures.tripped).toBe(true);
});

it('counts calls with other notes, key order, case, spacing and number or text pages as the same call', () => {
  const failures = new ToolFailures();
  failures.refused('search', { tool: 'search', what: 'QA', query: 'Lock-up ', page: 2, notes: 'first try' });
  expect(failures.refused('search', { page: '2', query: 'lock-up', what: 'qa', notes: 'again' })).toBe(true);
});

it('keeps different tools and different arguments apart across 120 distinct refused calls', () => {
  const failures = new ToolFailures();
  for (let i = 0; i < 120; i++) expect(failures.refused('search', { query: `q${i}` })).toBe(false);
  expect(failures.refused('read', { query: 'q0' })).toBe(false);
  expect(failures.tripped).toBe(false);
});

it('reads a list of documents as one argument', () => {
  const failures = new ToolFailures();
  failures.refused('read', { docs: ['a', 'b'] });
  expect(failures.refused('read', { docs: ['a', 'b'] })).toBe(true);
});
