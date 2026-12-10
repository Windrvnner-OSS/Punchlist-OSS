// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cleanDrafts, pendingRelations, type BlacklineDoc } from '../../src/backend/blacklines';
import { control } from '../../src/control';
import { reportCandidates } from '../../src/backend/reportsKit';

const doc = (docId: string, name: string, extra: Partial<BlacklineDoc> = {}): BlacklineDoc =>
  ({ docId, name, folder: '/room', rel: name, ...extra });
const comparison = (revised: string | null, original: string | null = null) =>
  ({ same: [], comparison: { revised, original }, reason: 'Marked comparison' });

describe('comparison relations', () => {
  it('recognizes neutral PDF and Word names and ignores a misleading name', () => {
    const docs = [
      doc('draft', 'Agreement.docx'),
      doc('pdf', 'Delivery.pdf', { relations: comparison('draft') }),
      doc('word', 'Delivery.docx', { relations: comparison('draft') }),
      doc('ordinary', 'Agreement redline.pdf'),
    ];
    expect(Object.fromEntries(cleanDrafts(docs))).toEqual({ pdf: 'draft', word: 'draft' });
  });

  it('keeps comparisons standalone without a known clean revised ID', () => {
    const docs = [
      doc('draft', 'Agreement.docx'),
      doc('unknown', 'Unknown.pdf', { relations: comparison('missing', 'draft') }),
      doc('absent', 'Absent.pdf', { relations: comparison(null, 'draft') }),
      doc('marked', 'Marked.pdf', { relations: comparison('unknown') }),
      doc('self', 'Self.pdf', { relations: comparison('self') }),
    ];
    expect(Object.fromEntries(cleanDrafts(docs))).toEqual({
      unknown: false, absent: false, marked: false, self: false,
    });
  });
});

describe('pending relations', () => {
  it('gates PDFs only until their current stage exhausts or a relation lands', () => {
    const exhausted = { tries: control.limits.describeTries, at: '2026-01-01T00:00:00Z' };
    const docs = [
      doc('unread', 'Unseen.PDF'),
      doc('described', 'Summary.pdf', { summary: '' }),
      doc('base-failed', 'Unread.pdf', { undescribed: exhausted }),
      doc('relation-failed', 'Summary.pdf', { summary: '', relationAttempt: exhausted }),
      doc('ordinary', 'Ordinary.pdf', { relations: { same: [], reason: 'Independent' } }),
      doc('comparison', 'Marked.pdf', { relations: comparison(null) }),
      doc('word', 'Agreement.docx'),
    ];
    expect([...pendingRelations(docs, true)]).toEqual(['unread', 'described']);
    expect([...pendingRelations(docs, false)]).toEqual([]);
  });
});

it('keeps pending drafts in report families but not in the sweep', () => {
  const first = { ...doc('first', 'First.pdf'), hash: 'first', size: 1 };
  const next = {
    ...doc('next', 'Next.pdf', { relations: { same: ['first'], reason: 'Revision' } }),
    hash: 'next', size: 1,
  };
  const result = reportCandidates([first, next], {
    where: (record) => record.rel, shut: new Set<string>(), blacklines: new Set<string>(),
    pending: new Set(['first']),
  });
  expect(result.docs.map(({ docId }) => docId)).toEqual(['next']);
  expect(result.earlier.get('next')).toEqual(['first']);
});
