import { describe, expect, it } from 'vitest';
import { projectChecklistRow } from '../../src/backend/checklistRow';

const agreement = { docId: 'credit', name: 'Credit agreement.pdf' };
const certificate = { docId: 'insurance', name: 'Insurance certificate.pdf' };
const documents = {
  given: [agreement, certificate],
  unreadable: new Set([certificate.docId]),
};
const item = { id: 'item-1', text: 'Admission wording' };
const at = '2026-07-01T09:00:00.000Z';

describe('projectChecklistRow', () => {
  it('preserves recorded wording and all three confirmed citations in order', () => {
    const sources = ['First clause', 'Coverage in place\n保証あり', 'Final clause'].map((quote, index) => ({
      doc: agreement.name, docId: agreement.docId, loc: String(index + 1), quote, quoteConfirmed: true as const,
    }));
    expect(projectChecklistRow(item, {
      result: 'ok', text: 'Recorded wording', at, sources,
    }, { ...documents, given: [agreement] })).toStrictEqual({
      id: item.id, text: 'Recorded wording', result: 'satisfied', at, docs: [agreement], sources,
    });
  });

  it('names unread documents separately on a gap and keeps the exact search trail', () => {
    const trail = [{ q: 'insurance certificate', n: 1 }, { q: 'final signed policy', n: 0 }];
    const need = 'The signed policy\nwith every endorsement.';
    expect(projectChecklistRow(item, {
      result: 'gap', at, need, trail,
    }, documents)).toStrictEqual({
      ...item, result: 'gap', at, need, docs: [agreement], unread: [certificate], searched: trail,
    });
  });

  it('keeps the recorded reason on an unsettled row without counting documents as read', () => {
    const why = 'No usable answer.\nThe schedules were not cited.';
    expect(projectChecklistRow(item, {
      result: 'unsettled', at, why,
    }, documents)).toStrictEqual({ ...item, result: 'unsettled', at, why, docs: [] });
  });
});
