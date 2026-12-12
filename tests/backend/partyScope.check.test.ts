// @vitest-environment node
/**
 * Party scoping: a document about another party never settles an item about the target. Run on several made-up
 * deals, with different parties, roles, file names and checklist topics, so nothing depends on one sample deal.
 */
import { describe, expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { deal, doc, setup, tag, val, type Call } from './aiKit';
import { agentReads, itemsIn } from './reviewKit';

type Scenario = {
  name: string; parties: string; target: string; other: string; otherRole: string;
  otherFile: string; targetFile: string; topic: string; otherTopic: string;
};
const SCENARIOS: Scenario[] = [
  {
    name: 'a buy-side deal', target: 'Bluefin Marine Ltd', other: 'Orchid Holdings', otherRole: 'buyer',
    parties: '- Target: Bluefin Marine Ltd\n- Seller: the founding family\n- Buyer: Orchid Holdings',
    otherFile: 'orchid_insurance_programme.pdf', targetFile: 'bluefin_fleet_records.pdf',
    topic: 'Insurance cover and claims history', otherTopic: 'The buyer’s insurance requirements',
  },
  {
    name: 'a financing with a lender', target: 'Kestrel Freight GmbH', other: 'Quayside Lending', otherRole: 'lender',
    parties: '- Target: Kestrel Freight GmbH\n- Lender: Quayside Lending\n- Sponsor: Marlow Advisers',
    otherFile: 'harbor_bank_credit_policy.pdf', targetFile: 'kestrel_customer_contracts.pdf',
    topic: 'Customer contracts and termination rights', otherTopic: 'The lender’s covenant requirements',
  },
  {
    name: 'a sell-side deal', target: 'Pinewood Retail Inc', other: 'Ridgeline Funds', otherRole: 'sponsor',
    parties: '- Target: Pinewood Retail Inc\n- Sponsor: Ridgeline Funds\n- Adviser: Tallow & Co',
    otherFile: 'summit_fund_terms.pdf', targetFile: 'pinewood_lease_schedule.pdf',
    topic: 'Property lease schedule', otherTopic: 'The sponsor’s reporting requirements',
  },
];

/** a standard-model reply of "ok", each cited document with the party the model says it is about */
const okOn = (cites: (c: Call) => { doc: string; about?: unknown }[]) => (c: Call) => ({
  items: itemsIn(c).map((it) => ({
    id: it.tag,
    ...(c.prompt.includes('Add "where"')
      ? { result: 'ok', where: cites(c).map((x) => ({ ...x, page: 2, quote: 'Words from the document.' })) }
      : { result: 'ok' }),
  })),
});

const list = (...texts: string[]) => ({
  broad: texts.map((text, i) => ({ id: `e${i + 1}`, text })),
  product: [],
  sector: [],
});

async function withParties(repo: Parameters<typeof deal>[0], text: string) {
  const current = val(await repo.get('deal', 'd1'));
  const data = { ...(current!.envelope.data as object), memory: [{ topic: 'parties', text }] };
  val(await repo.transaction({ writes: [{ kind: 'deal', id: 'd1', data, expectedRev: current!.rev }] }));
}

/** a stand-in agent that cites only the `keep` documents for every item, each labeled as `label` says */
function agentCiting(all: DocRecord[], keep: DocRecord[], label: (d: DocRecord) => unknown) {
  const usual = agentReads({ d1: all });
  const handles = new Map<string, DocRecord>();
  return (c: Call) => {
    // the documents are listed in the turn that reads them; later turns refer to them by id only
    for (const d of keep) if (tag(c, d) !== 'doc_?') handles.set(tag(c, d), d);
    const reply = usual(c) as { items?: { where: { doc: string }[] }[] };
    for (const item of reply.items ?? []) {
      item.where = item.where.filter((w) => handles.has(w.doc));
      item.where = item.where.map((w) => ({ ...w, about: label(handles.get(w.doc)!) }));
    }
    return reply;
  };
}

describe.each(SCENARIOS)('party scoping in the check: $name', (sc) => {
  const OTHER = doc(91, sc.otherFile, { summary: `A document about ${sc.other}.` });
  const TARGET = doc(92, sc.targetFile, { summary: `A document about ${sc.target}.` });
  const ITEM = list(sc.topic);
  const OTHER_ITEM = list(sc.otherTopic);

  async function firstPass(answer: (c: Call) => object, items: typeof ITEM, parties: string | null = sc.parties) {
    const s = setup(answer, { d1: [OTHER, TARGET] }, { checklist: () => items });
    await deal(s.repo);
    if (parties !== null) await withParties(s.repo, parties);
    const result = val(await s.ai.firstPass('d1'));
    const rows = val(await s.ai.checklist('d1'));
    const need = rows.map((row) => row.need ?? '').join('\n');
    return { result, calls: s.calls, need, rows };
  }

  it('leaves an item a gap when the only document cited is about another party, naming it', async () => {
    const otherOnly = okOn((c) => [{ doc: tag(c, OTHER), about: sc.other }]);
    const { result, calls, need } = await firstPass(otherOnly, ITEM);
    expect(result.gaps).toEqual([{ id: 'e1', title: sc.topic }]);
    expect(need).toContain(`${sc.otherFile} (${sc.other})`);
    const check = calls.find((c) => c.prompt.includes('Add "where"'))!;
    expect(check.prompt).toContain('A document about another party does not satisfy an item about the target.');
    expect(check.prompt).toContain('"about"');
  });

  it('keeps the item satisfied when a document about the target is cited too', async () => {
    const both = okOn((c) => [
      { doc: tag(c, OTHER), about: sc.other },
      { doc: tag(c, TARGET), about: sc.target },
    ]);
    expect((await firstPass(both, ITEM)).result.gaps).toEqual([]);
  });

  it('keeps an item that names the buyer satisfied by the buyer’s document', async () => {
    const otherOnly = okOn((c) => [{ doc: tag(c, OTHER), about: sc.other }]);
    expect((await firstPass(otherOnly, OTHER_ITEM)).result.gaps).toEqual([]);
  });

  it('ignores a citation that cannot be placed: a target document on a page it lacks does not count', async () => {
    const missingPage = (c: Call) => ({
      items: itemsIn(c).map((it) => ({
        id: it.tag,
        result: 'ok',
        where: [
          { doc: tag(c, OTHER), page: 2, quote: 'Words from the document.', about: sc.other },
          { doc: tag(c, TARGET), page: 9999, quote: 'Words from the document.', about: sc.target },
        ],
      })),
    });
    expect((await firstPass(missingPage, ITEM)).result.gaps).toEqual([{ id: 'e1', title: sc.topic }]);
  });

  it('asks again when a cited place has no party label, and uses the corrected reply', async () => {
    let asked = 0;
    const answer = (c: Call) => {
      if (!c.prompt.includes('Add "where"')) return okOn(() => [])(c);
      asked += 1;
      const about = asked === 1 ? undefined : sc.other;
      return okOn((x) => [{ doc: tag(x, OTHER), about }])(c);
    };
    const { result } = await firstPass(answer, ITEM);
    expect(asked).toBeGreaterThan(1);
    expect(result.gaps).toEqual([{ id: 'e1', title: sc.topic }]);
  });

  it('changes nothing without a parties file', async () => {
    const otherOnly = okOn((c) => [{ doc: tag(c, OTHER) }]);
    const { result, calls, rows } = await firstPass(otherOnly, ITEM, null);
    expect(result.gaps).toEqual([]);
    expect(rows.map(({ id, result }) => ({ id, result }))).toEqual([{ id: 'e1', result: 'satisfied' }]);
    const settling = calls.filter((call) => call.prompt.includes('Add "where"'));
    expect(settling).toHaveLength(1);
    const [batch] = settling;
    expect(itemsIn(batch)).toEqual([{ tag: 'e1', text: sc.topic }]);
    expect(tag(batch, OTHER)).not.toBe('doc_?');
    expect(batch.files.map(({ name }) => name)).toContainEqual(expect.stringContaining(sc.otherFile));
    expect(calls.every((call) => !call.prompt.includes('"about"'))).toBe(true);
  });

  describe('the first look of new items, by the fast model', () => {
    const many = {
      broad: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, text: `${sc.topic}, point ${i + 1}` })),
      product: [],
      sector: [],
    };
    /** the standard model labels what it cites too; the checklist rows say where each item ended */
    async function newItems(agent: (c: Call) => unknown, cites: DocRecord) {
      const answer = okOn((c) => [{ doc: tag(c, cites), about: cites === OTHER ? sc.other : sc.target }]);
      const s = setup(answer, { d1: [OTHER, TARGET] }, { checklist: () => many, agent });
      await deal(s.repo);
      await withParties(s.repo, sc.parties);
      val(await s.ai.firstPass('d1'));
      return val(await s.ai.checklist('d1')).map((row) => row.result);
    }

    it('turns every "ok" on another party’s document into a gap, not only a sample of five', async () => {
      const results = await newItems(agentCiting([OTHER, TARGET], [OTHER], () => sc.other), OTHER);
      expect(results).toEqual(Array(12).fill('gap'));
    });

    it('sends every satisfied item whose quick look has no label to the standard model, not five', async () => {
      let quickAnswer: ((c: Call) => object) | null = null;
      const standard = okOn((c) => [{ doc: tag(c, TARGET), about: sc.target }]);
      const answer = (c: Call) => (quickAnswer && !c.prompt.includes('Add "where"') ? quickAnswer(c) : standard(c));
      const s = setup(answer, { d1: [OTHER, TARGET] }, { checklist: () => many });
      await deal(s.repo);
      await withParties(s.repo, sc.parties);
      val(await s.ai.firstPass('d1'));
      const unlabeled = (c: Call) => ({ doc: tag(c, TARGET) });
      quickAnswer = (c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, result: 'ok', where: [unlabeled(c)] })) });
      s.calls.length = 0;
      val(await s.ai.checkAll({ dealId: 'd1' }));
      const asked = s.calls.filter((c) => c.prompt.includes('Add "where"')).flatMap((c) => itemsIn(c));
      expect(new Set(asked.map((it) => it.tag)).size).toBe(12);
    });

    it('ignores a label on a citation whose page does not exist', async () => {
      const usual = agentCiting([OTHER, TARGET], [OTHER, TARGET], (d) => (d === OTHER ? sc.other : sc.target));
      const agent = (c: Call) => {
        const reply = usual(c) as { items?: { where: { doc: string; page: number; about: unknown }[] }[] };
        for (const item of reply.items ?? []) {
          for (const w of item.where) if (w.about === sc.target) w.page = 999;
        }
        return reply;
      };
      expect(await newItems(agent, OTHER)).toEqual(Array(12).fill('gap'));
    });

    it('keeps an "ok" on the target’s own document', async () => {
      const results = await newItems(agentCiting([OTHER, TARGET], [TARGET], () => sc.target), TARGET);
      expect(results).toEqual(Array(12).fill('satisfied'));
    });

    it('hands an item whose documents carry no label to the standard model, which scopes it', async () => {
      const results = await newItems(agentCiting([OTHER, TARGET], [OTHER], () => undefined), OTHER);
      expect(results).toEqual(Array(12).fill('gap'));
    });
  });

  describe('a finding raised on an item', () => {
    const finding = (cites: (c: Call) => { doc: string; about?: unknown }[]) => (c: Call) => ({
      items: itemsIn(c).map((it) => ({
        id: it.tag,
        result: 'finding',
        title: `${sc.topic} is not settled`,
        workstream: 'Other',
        body: ['The document says it is open. [^1]'],
        sources: cites(c).map((x) => ({ ...x, page: 3, quote: 'Words from the document.' })),
      })),
    });
    it('is not raised from a document about another party alone', async () => {
      const { result } = await firstPass(finding((c) => [{ doc: tag(c, OTHER), about: sc.other }]), ITEM);
      expect(result.written).toEqual([]);
      expect(result.gaps).toEqual([{ id: 'e1', title: sc.topic }]);
    });
    it('is raised when a document about the target is cited too, or the item is about the buyer', async () => {
      const both = finding((c) => [
        { doc: tag(c, OTHER), about: sc.other },
        { doc: tag(c, TARGET), about: sc.target },
      ]);
      expect((await firstPass(both, ITEM)).result.written).toHaveLength(1);
      const otherOnly = finding((c) => [{ doc: tag(c, OTHER), about: sc.other }]);
      expect((await firstPass(otherOnly, OTHER_ITEM)).result.written).toHaveLength(1);
    });
  });
});
