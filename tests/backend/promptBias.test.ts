// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { setup, doc, val, deal, itemsIn, Mem, OK, affectedAs, type Call } from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement', 'lock', 'ratio'] });
const TS = doc(2, 'Term sheet.pdf', { pages: 12, words: ['term', 'sheet', 'lock', 'ratio'] });
const LATEST = 'Use the latest version of a document unless asked to look at an older one.';
const point = (n: number) => ({ id: `q${n}`, text: `Point ${n} is dealt with in the credit agreement` });
const list = () => ({ broad: [1, 2, 3].map(point), product: [], sector: [] });
const allOk = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

describe('the check prompt carries no unrequested bias', () => {
  it('a standard check names no lender and asks for the latest version', async () => {
    const s = setup(allOk, { d1: [FA, TS] }, { shared: new Mem(), installId: 'pc', checklist: list });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const { prompt } = s.calls[0];
    for (const gone of ['lender', 'should have it', 'only report what other documents say', 'one or two places']) {
      expect(prompt).not.toContain(gone);
    }
    expect(prompt).toContain(LATEST);
    expect(prompt).toContain('Add "where"');
    expect(prompt).toContain('"result": "finding"');
    expect(prompt).toContain('"result": "more"');
  });

  it('the fast model’s quick look asks for no place and the latest version', async () => {
    const recs = { d1: [FA, TS] };
    const affects = (c: Call) => affectedAs(c, 'C1', 'C2', 'C3');
    const s = setup(allOk, recs, { shared: new Mem(), installId: 'pc', checklist: list, affects });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    recs.d1 = [...recs.d1, doc(4, 'Side letter.pdf', { words: ['side', 'letter', 'facility'] })];
    const n = s.calls.length;
    val(await s.ai.firstPass('d1'));
    const looks = s.calls.slice(n).filter((c) => c.model === 'fast');
    expect(looks.length).toBeGreaterThan(0);
    for (const look of looks) {
      expect(look.prompt).not.toContain('Add "where"');
      expect(look.prompt).toContain(LATEST);
    }
  });

  it('the merge prompt does not cast the writer as a lender’s counsel', async () => {
    const reply = (c: Call) => (c.prompt.includes('Two people answered it differently') ? { text: 'One answer.' } : {});
    const s = setup(reply, {});
    val(await s.ai.merge!({ dealId: 'd1', question: 'Q?', app: 'A', log: 'B' }));
    const prompt = s.calls.find((c) => c.prompt.includes('Two people answered it differently'))!.prompt;
    expect(prompt).not.toContain('lender');
  });
});
