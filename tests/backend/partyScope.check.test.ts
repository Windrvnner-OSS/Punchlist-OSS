// @vitest-environment node
/** Party scoping: a document about another party never settles an item about the target. */
import { describe, expect, it } from 'vitest';
import { deal, doc, setup, tag, val, type Call } from './aiKit';
import { itemsIn } from './reviewKit';

const PARTIES = '- Target: Acme Foods Ltd\n- Seller: founding family\n- Buyer: Northgate Capital Partners';
const BUYER = doc(91, 'buyer_esg_framework.pdf', { summary: 'The buyer’s ESG framework.' });
const TARGET = doc(92, 'target_sustainability_report.pdf', { summary: 'The target’s sustainability report.' });
const ESG = { broad: [{ id: 'e1', text: 'ESG policies and reporting' }], product: [], sector: [] };
const BUYER_ITEM = { broad: [{ id: 'e2', text: 'The buyer’s ESG investing requirements' }], product: [], sector: [] };
const BUYER_PARTY = 'Northgate Capital Partners';
const TARGET_PARTY = 'Acme Foods Ltd';

/** a standard-model reply of "ok", each cited document with the party the model says it is about */
const okOn = (cites: (c: Call) => { doc: string; about?: unknown }[]) => (c: Call) => ({
  items: itemsIn(c).map((it) => ({
    id: it.tag,
    ...(c.prompt.includes('Add "where"')
      ? { result: 'ok', where: cites(c).map((x) => ({ ...x, page: 2, quote: 'Words from the document.' })) }
      : { result: 'ok' }),
  })),
});

async function firstPass(answer: (c: Call) => object, list: typeof ESG, parties: string | null = PARTIES) {
  const s = setup(answer, { d1: [BUYER, TARGET] }, { checklist: () => list });
  await deal(s.repo);
  if (parties !== null) await withParties(s.repo, parties);
  const result = val(await s.ai.firstPass('d1'));
  const need = val(await s.ai.checklist('d1')).map((row) => row.need ?? '').join('\n');
  return { result, calls: s.calls, need };
}

async function withParties(repo: Parameters<typeof deal>[0], text: string) {
  const current = val(await repo.get('deal', 'd1'));
  const data = { ...(current!.envelope.data as object), memory: [{ topic: 'parties', text }] };
  val(await repo.transaction({ writes: [{ kind: 'deal', id: 'd1', data, expectedRev: current!.rev }] }));
}

describe('party scoping in the check', () => {
  it('leaves an item a gap when the only document cited is about another party, naming it', async () => {
    const buyerOnly = okOn((c) => [{ doc: tag(c, BUYER), about: BUYER_PARTY }]);
    const { result, calls, need } = await firstPass(buyerOnly, ESG);
    expect(result.gaps).toEqual([{ title: 'ESG policies and reporting' }]);
    expect(need).toContain(`buyer_esg_framework.pdf (${BUYER_PARTY})`);
    const check = calls.find((c) => c.prompt.includes('Add "where"'))!;
    expect(check.prompt).toContain('A document about another party does not satisfy an item about the target.');
    expect(check.prompt).toContain('"about"');
  });

  it('keeps the item satisfied when a document about the target is cited too', async () => {
    const both = okOn((c) => [
      { doc: tag(c, BUYER), about: BUYER_PARTY },
      { doc: tag(c, TARGET), about: TARGET_PARTY },
    ]);
    expect((await firstPass(both, ESG)).result.gaps).toEqual([]);
  });

  it('keeps an item that names the buyer satisfied by the buyer’s document', async () => {
    const buyerOnly = okOn((c) => [{ doc: tag(c, BUYER), about: BUYER_PARTY }]);
    expect((await firstPass(buyerOnly, BUYER_ITEM)).result.gaps).toEqual([]);
  });

  it('ignores a citation that cannot be placed: a target document on a page it lacks does not count', async () => {
    const missingPage = (c: Call) => ({
      items: itemsIn(c).map((it) => ({
        id: it.tag,
        result: 'ok',
        where: [
          { doc: tag(c, BUYER), page: 2, quote: 'Words from the document.', about: BUYER_PARTY },
          { doc: tag(c, TARGET), page: 9999, quote: 'Words from the document.', about: TARGET_PARTY },
        ],
      })),
    });
    expect((await firstPass(missingPage, ESG)).result.gaps).toEqual([{ title: 'ESG policies and reporting' }]);
  });

  it('asks again when a cited place has no party label, and uses the corrected reply', async () => {
    let asked = 0;
    const answer = (c: Call) => {
      if (!c.prompt.includes('Add "where"')) return okOn(() => [])(c);
      asked += 1;
      const about = asked === 1 ? undefined : BUYER_PARTY;
      return okOn((x) => [{ doc: tag(x, BUYER), about }])(c);
    };
    const { result } = await firstPass(answer, ESG);
    expect(asked).toBeGreaterThan(1);
    expect(result.gaps).toEqual([{ title: 'ESG policies and reporting' }]);
  });

  it('changes nothing without a parties file', async () => {
    const buyerOnly = okOn((c) => [{ doc: tag(c, BUYER) }]);
    const { result, calls } = await firstPass(buyerOnly, ESG, null);
    expect(result.gaps).toEqual([]);
    expect(calls.every((c) => !c.prompt.includes('"about"'))).toBe(true);
  });

  it('settles every new item’s first-look "ok" in the standard model, not a sample of five', async () => {
    const many = {
      broad: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, text: `ESG policy number ${i + 1}` })),
      product: [],
      sector: [],
    };
    const buyerOnly = okOn((c) => [{ doc: tag(c, BUYER), about: BUYER_PARTY }]);
    expect((await firstPass(buyerOnly, many)).result.gaps).toHaveLength(12);
  });

  describe('a finding raised on an item', () => {
    const finding = (cites: (c: Call) => { doc: string; about?: unknown }[]) => (c: Call) => ({
      items: itemsIn(c).map((it) => ({
        id: it.tag,
        result: 'finding',
        title: 'Animal welfare standards remain under review',
        workstream: 'Other',
        body: ['The framework says they are under review. [1]'],
        sources: cites(c).map((x) => ({ ...x, page: 3, quote: 'Words from the document.' })),
      })),
    });
    it('is not raised from a document about another party alone', async () => {
      const { result } = await firstPass(finding((c) => [{ doc: tag(c, BUYER), about: BUYER_PARTY }]), ESG);
      expect(result.written).toEqual([]);
      expect(result.gaps).toEqual([{ title: 'ESG policies and reporting' }]);
    });
    it('is raised when a document about the target is cited too, or the item is about the buyer', async () => {
      const both = finding((c) => [
        { doc: tag(c, BUYER), about: BUYER_PARTY },
        { doc: tag(c, TARGET), about: TARGET_PARTY },
      ]);
      expect((await firstPass(both, ESG)).result.written).toHaveLength(1);
      const buyerOnly = finding((c) => [{ doc: tag(c, BUYER), about: BUYER_PARTY }]);
      expect((await firstPass(buyerOnly, BUYER_ITEM)).result.written).toHaveLength(1);
    });
  });
});
