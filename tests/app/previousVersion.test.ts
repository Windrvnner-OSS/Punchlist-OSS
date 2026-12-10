// "Previous version" on a finding shows the words an update replaced, never an update that left them as they were.
import { describe, it, expect } from 'vitest';
import { findingHistory, previousVersion } from '../../src/app/findings';

describe('the previous version of a finding', () => {
  it('is the latest update that replaced the words', () => {
    const one = { kind: 'reassessed', from: ['First.'], to: ['Second.'] };
    const same = { kind: 'reassessed', from: ['Second.'], to: ['Second.'] };
    expect(previousVersion([one, { kind: 'edited' }, same])).toBe(one);
    expect(previousVersion([same])).toBeUndefined();
    expect(previousVersion([one, { kind: 'reassessed', from: ['Second.'], to: ['Third.'] }])?.from).toEqual(['Second.']);
  });
});

it('shows the latest replaced detail as stored when it cannot be parsed', () => {
  const from = { paragraph: 'Earlier text', citation: { cite: 'as stored' } };
  const audit = { finding: [{
    opId: 'update', recordId: 'finding', dealId: 'deal', actor: 'reviewer',
    at: '2026-01-01T00:00:00.000Z', kind: 'reassessed' as const, from, to: ['New text'],
  }] };
  const history = findingHistory({ audit, findings: {} }, 'finding');
  expect(history.previous?.text).toBe(JSON.stringify(from));
  expect(history.last?.from).toEqual(from);
});
