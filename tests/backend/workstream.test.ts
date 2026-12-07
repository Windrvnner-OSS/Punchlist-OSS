// A workstream the model proposes for a finding comes only from the firm's list, or is left blank.
import { describe, it, expect } from 'vitest';
import { WORKSTREAMS } from '../../src/domain/model';
import { workstreamOf } from '../../src/domain/workstreams';

describe('the workstream a model proposes', () => {
  it('is taken from the firm\'s list in its spelling, and left blank when it is anything else', () => {
    expect(workstreamOf('légal')).toBe('Legal');
    expect(workstreamOf('Legal')).toBe('Legal');
    expect(workstreamOf('  environmental & SOCIAL ')).toBe('Environmental & Social');
    expect(workstreamOf('Regulatory')).toBe(''); expect(workstreamOf('')).toBe(''); expect(workstreamOf(undefined)).toBe(''); expect(workstreamOf(3)).toBe('');
  });
});

describe('the default workstreams', () => {
  it('are title-cased, and end with the Other catch-all', () => {
    expect(WORKSTREAMS).toEqual([
      'Technical', 'Legal', 'Commercial', 'Financial', 'Structure', 'Insurance', 'Tax', 'Regulatory & Permits',
      'Real Estate', 'HR & Benefits', 'IT & Cyber', 'Antitrust & FDI', 'Compliance', 'Environmental & Social', 'Other',
    ]);
    expect(workstreamOf('real estate')).toBe('Real Estate');
    expect(workstreamOf(' hr & BENEFITS')).toBe('HR & Benefits');
    expect(workstreamOf('other')).toBe('Other');
  });
});
