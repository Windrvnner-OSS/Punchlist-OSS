// @vitest-environment node
// What a check writes when the agent's look cannot be used: an item the standard model turned down is not settled,
// and a gap keeps the searches that found nothing when a later run looks at it again.
import { withEvidenceDocs } from './evidenceDocsKit';
import { describe, it, expect } from 'vitest';
import { setup, doc, val, deal, itemsIn, Mem, OK, type Call, recordMatches } from './reviewKit';
import type { AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] });
const list = () => ({ broad: [{ id: 'b1', text: 'The facility agreement is signed' }], product: [], sector: [] });
const standardOk = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
const rows = async (s: ReturnType<typeof setup>) => val(await s.ai.checklist('d1'));

describe('a look that could not be used', () => {
  it('leaves an item the standard model turned down not settled, though it was satisfied before', async () => {
    let turnedDown = false;
    const more = { result: 'more', need: 'the signed copy' };
    const standard = (c: Call) => ({
      items: itemsIn(c).map((it) => ({ id: it.tag, ...(turnedDown ? more : OK(c)) })),
    });
    const s = setup(standard, { d1: [FA] }, { shared: new Mem(), installId: 'pc', checklist: list });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect((await rows(s))[0].result).toBe('satisfied');
    turnedDown = true;
    const original = s.svc.complete.bind(s.svc);
    // the agent's replies cannot be read; the standard model still answers
    const isAgent = (system?: string) => !!system?.includes('You are checking a batch');
    s.svc.complete = async (input) => (isAgent(input.system) ? 'Sorry?' : original(input));
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect((await rows(s))[0].result).toBe('unsettled');
  });

  it('keeps the searches of a gap that a later run looks at again', async () => {
    let docs: DocRecord[] = [doc(1, 'Datum.pdf', { words: ['datum'] })];
    let ids: string[] = [];
    const agent = (c: Call) => {
      if (/This is turn 1 of/.test(c.prompt)) {
        ids = recordMatches(c.prompt).map((m) => m[1]);
        return { tool: 'find', query: 'zeta insurance' };
      }
      return { items: ids.map((id) => ({ id, result: 'gap', need: 'the zeta insurance policy' })) };
    };
    const service: AiDocs = withEvidenceDocs({
      attachedRoom: () => 'Attachments', records: () => docs,
      wanted: async (_d, want) => docs.filter((r) => want.includes(r.docId))
        .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
    });
    const item = { broad: [{ id: 'c1', text: 'Zeta insurance is bound' }], product: [], sector: [] };
    const s = setup(standardOk, { d1: docs }, {
      shared: new Mem(), installId: 'pc', docs: service, agent, checklist: () => item,
    } as never);
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect((await rows(s))[0].searched).toEqual([{ q: 'zeta insurance', n: 0 }]);
    docs = [...docs, doc(2, 'Zeta board minutes.pdf', { words: ['zeta', 'board', 'minutes'] })];
    s.recs.d1 = docs;
    val(await s.ai.firstPass('d1'));
    expect((await rows(s))[0]).toMatchObject({ result: 'gap' });
    expect((await rows(s))[0].searched?.length).toBeGreaterThan(0);
  });
});
