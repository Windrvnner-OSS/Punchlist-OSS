import { describe, expect, it } from 'vitest';
import { draftDate } from '../../src/app/citations';

const draft = { doc: 'Agreement.pdf', docId: 'agreement', folder: 'vdr/Archive' };

describe('draft date labels', () => {
  it('shows an ISO date with the year when requested', () => {
    const dated = { ...draft, date: '2026-04-05' };
    expect(draftDate(dated)).toBe('Apr 5');
    expect(draftDate(dated, true)).toBe('Apr 5, 2026');
  });

  it.each([null, 'April 5'])('uses the folder name for date %s', (date) => {
    expect(draftDate({ ...draft, date }, true)).toBe('Archive');
  });
});
