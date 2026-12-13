// @vitest-environment node
// #429: a document the service rejected, which the checklist names as unread, is not counted as read in progress.
import { describe, expect, it } from 'vitest';
import { deal, doc, itemsIn, Mem, OK, setup, val, type Call } from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'lock', 'ratio'] });
const list = () => ({
  broad: [
    { id: 'c1', text: 'The credit agreement is in the data room' },
    { id: 'c3', text: 'A decommissioning bond is in place' },
  ],
  product: [], sector: [],
});
const script = (c: Call) => ({
  items: itemsIn(c).map((it) => it.text.includes('data room')
    ? { id: it.tag, ...OK(c) } : { id: it.tag, result: 'more', need: 'a decommissioning bond' }),
});

describe('Overview read counts agree with the Checklist detail', () => {
  it('a document the service rejected, named unread by the gap, is not counted as read', async () => {
    const failedSends = {
      error: 'Provider could not read the bond', service: 'claude', tries: 3, at: '2026-12-06T10:00:00Z',
    };
    const rejected = { ...doc(4, 'Audited Financial Statements.pdf', { words: [] }), failedSends };
    const s = setup(script, { d1: [FA, rejected] }, { shared: new Mem(), installId: 'pc', checklist: list });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const gap = val(await s.ai.checklist('d1')).find((r) => r.id === 'c3')!;
    expect(gap.unread).toEqual([{ docId: rejected.docId, name: rejected.name }]);
    expect(gap.docs.map((d) => d.docId)).not.toContain(rejected.docId);
    const progress = val(await s.ai.progress('d1'));
    const readIn = progress.folders.reduce((sum, f) => sum + f.read, 0);
    const filesIn = progress.folders.reduce((sum, f) => sum + f.files, 0);
    expect(filesIn).toBe(2);
    // the Credit Agreement is read through item c1; the audit is not read
    expect(readIn).toBe(1);
  });
});
