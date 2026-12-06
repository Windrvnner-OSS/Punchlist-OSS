import { describe, it, expect } from 'vitest';
import { canAddToSources, inSources } from '../../src/app/citations';

const S = (doc: string, loc: string, docId: string) => ({ doc, loc, docId });

describe('Add to Sources', () => {
  const finding = { sources: [S('Credit agreement (draft 3).pdf', 'p. 142', 'doc_ca3')] };
  it('is offered for a finished file not among the finding’s sources, told apart by id', () => {
    const archived = { doc: 'Credit agreement (draft 3).pdf', docId: 'doc_ca3_archive' };
    expect(canAddToSources(finding, archived)).toBe(true);
    expect(canAddToSources(finding, { ...archived, state: 'done' })).toBe(true);
    expect(inSources(finding, 'doc_ca3')).toBe(true);
    expect(inSources(finding, 'doc_ca3_archive')).toBe(false);
  });
  it('is not offered off a finding, while attaching, or for a file already among its sources', () => {
    expect(canAddToSources(null, { doc: 'Land lease.pdf', docId: 'doc_land' })).toBe(false);
    expect(canAddToSources(finding, { doc: 'Land lease.pdf', docId: 'doc_land', state: 'pending' })).toBe(false);
    expect(canAddToSources(finding, { doc: 'Land lease.pdf', state: 'done' })).toBe(false);
    expect(canAddToSources(finding, { doc: 'Credit agreement (draft 3).pdf', docId: 'doc_ca3' })).toBe(false);
  });
});
