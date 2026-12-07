// Which workstream a gap question or a blank finding takes from its checklist item: a heading that names one wins
// over the model's match, which fills what no heading settles (decisions: workstreams).
import { describe, expect, it } from 'vitest';
import { checklistWorkstream } from '../../src/domain/workstreams';

describe('the workstream an item gives', () => {
  it('is the subsection\'s workstream, else the section\'s, else the one the import matched, else blank', () => {
    expect(checklistWorkstream({ section: 'Legal', subsection: 'tax', workstream: 'Other' })).toBe('Tax');
    expect(checklistWorkstream({ section: 'legal', subsection: 'Notes', workstream: 'Other' })).toBe('Legal');
    expect(checklistWorkstream({ section: 'Corporate', workstream: 'real estate' })).toBe('Real Estate');
    expect(checklistWorkstream({ section: 'Corporate' })).toBe('');
  });

  it('never replaces a finding\'s own workstream, and fills one the model left blank', () => {
    const item = { section: 'Corporate', workstream: 'Real Estate' };
    expect(checklistWorkstream(item, { workstream: 'Tax', aiWorkstream: true })).toBe('Tax');
    expect(checklistWorkstream(item, { workstream: '', aiWorkstream: true })).toBe('Real Estate');
    expect(checklistWorkstream(item, { workstream: '', aiWorkstream: false })).toBe('');
  });
});
