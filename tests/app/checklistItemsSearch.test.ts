// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { SetItemsOff } from '../../src/app/commands/checklist';
import { CreateQuestion } from '../../src/app/commands/questions';
import { CreateFinding } from '../../src/app/commands/findings';
import { bringIn } from '../../src/app/checklistImport';
import { itemId, type Item } from '../../src/domain/checklist';
import { allHits, loadAllForSearch, type HitKind } from '../../src/app/search';
import * as words from '../../src/domain/words';
import { ITEMS } from '../fixtures/pastedList';
import { pc, list, deal } from './checklistItemsKit';

function countedSearchItems(deals: string[], texts: string[]) {
  let scans = 0;
  let readTexts = 0;
  const records: Record<string, Item> = {};
  for (const dealId of deals) {
    for (const text of texts) {
      const id = itemId(dealId, text);
      records[id] = {
        id, dealId, off: false,
        get text() { readTexts++; return text; },
      } as Item;
    }
  }
  const items = new Proxy(records, {
    ownKeys(target) {
      scans++;
      return Reflect.ownKeys(target);
    },
  });
  return {
    items, scans: () => scans, texts: () => readTexts,
    reset() {
      scans = 0;
      readTexts = 0;
    },
  };
}

describe('checklist items appear in search (decisions, Checklist; #2)', () => {
  it(
    'an item is found by its wording under Checklist items, after Findings, and opens on its deal’s ' +
    'Checklist with the item open',
    async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const k = await deal(A, 'Proseware'); const o = await deal(A, 'Wingtip');
    await bringIn(A.store, list('broad', '',
      ['Lease term runs at least five years past the PPA term',
      'Landowner consents to the lender’s collateral assignment', 'Interconnection agreement is executed']));
    await A.store.dispatch(SetItemsOff,
      { dealId: o, off: [itemId(o, 'Lease term runs at least five years past the PPA term')] });
    await A.store.dispatch(CreateFinding,
      { dealId: k, title: 'Lease term is short of the PPA term', workstream: 'Legal' }, { quiet: true });
    await A.store.dispatch(CreateQuestion, { dealId: k, text: 'Please confirm the lease term' }, { quiet: true });
    const found = allHits(A.store.get(), 'LEASE TERM');
    const count = (kind: HitKind) => found.filter((h) => h.kind === kind).length;
    expect([count('finding'), count('item'), count('question')]).toEqual([1, 2, 1]);
    const hits = found.filter((h) => h.kind === 'item');
    expect(hits.map((h) => [h.title, h.where])).toEqual(
      [['Lease term runs at least five years past the PPA term', 'Project Proseware'],
      ['Lease term runs at least five years past the PPA term', 'Project Wingtip']]);
    // a turned-off item too, as its Checklist lists it
    const leaseItem = itemId(k, 'Lease term runs at least five years past the PPA term');
    expect(hits[0]).toMatchObject({ dealId: k, key: `item|${k}|${leaseItem}` });
    expect(new Set(allHits(A.store.get(), 'lease term').map((h) => h.key)).size).toBe(4);
    // the same wording in two deals is two hits, each its own key
    // the words in their order, as elsewhere in search
    expect(allHits(A.store.get(), 'collateral lender')).toEqual([]);
    expect(allHits(A.store.get(), 'inter-connection')).toEqual([]);
    expect(allHits(A.store.get(), 'interconnection').map((h) => h.where))
      .toEqual(['Project Proseware', 'Project Wingtip']);
  });

  it('a deal with no items of its own is searched by what its check holds, read once when search opens', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const k = await deal(A, 'Proseware');
    const rows = [{ id: 'm1', text: 'Debt service reserve covers six months', result: 'gap' as const, docs: [] }];
    let reads = 0; (A.store.services.ai as any).checklist = async () => { reads++; return { ok: true, value: rows }; };
    expect(allHits(A.store.get(), 'reserve')).toEqual([]);                                // not read yet
    await loadAllForSearch(A.store); await loadAllForSearch(A.store);
    expect(reads).toBe(1);
    expect(allHits(A.store.get(), 'reserve')[0]).toMatchObject({
      kind: 'item', title: 'Debt service reserve covers six months', dealId: k, key: `item|${k}|m1`,
    });
  });

  it('a keystroke across 10 deals of 2,000 items each stays quick', async ({ onTestFinished }) => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const deals: string[] = [];
    for (const n of ['Proseware', 'Wingtip', 'Trey', 'Alpine', 'Lucerne', 'Adventure Works', 'Coho', 'Munson',
      'Yonder', 'Fourth Coffee']) deals.push(await deal(A, n));
    // the realistic list's 120 items, each asked of the parts of a project a lender's counsel splits them over
    const parts = ['the array', 'the substation', 'the gen-tie', 'the battery yard', 'the O&M building',
      'the access road', 'the laydown area', 'the collection system', 'the met stations', 'the switchyard',
      'the inverter pads', 'the fencing', 'the drainage', 'the cable route', 'the water supply',
      'the SCADA system', 'the spare parts store'];
    const texts = parts.flatMap((p) => ITEMS.map((x) => `${x.t.replace(/[.;]$/, '')}, for ${p}`)).slice(0, 2000);
    const before = A.store.get();
    const counted = countedSearchItems(deals, texts);
    const searchState = { ...before, items: counted.items };
    expect(Object.keys(counted.items)).toHaveLength(20000);

    let ranks = 0;
    const search = words.wordStartSearch;
    const matcher = vi.spyOn(words, 'wordStartSearch').mockImplementation((query) => {
      const original = search(query);
      return {
        ...original,
        rankKey: (text) => {
          ranks++;
          return original.rankKey(text);
        },
      };
    });
    onTestFinished(() => { matcher.mockRestore(); });

    // Cold search groups every item and reads its wording once to remember the matching key.
    counted.reset();
    const cold = allHits(searchState, 'l').filter((hit) => hit.kind === 'item');
    expect(counted.scans()).toBe(1);
    expect(counted.texts()).toBe(20000 + cold.length);
    expect(ranks).toBe(20000);

    // Later keystrokes never regroup or renormalize the items, even for queries with many hits.
    const warm = (query: string) => {
      counted.reset();
      ranks = 0;
      const hits = allHits(searchState, query);
      expect(ranks).toBe(20000);
      expect(counted.scans()).toBe(0);
      expect(counted.texts()).toBe(hits.filter((hit) => hit.kind === 'item').length);
      return hits.length;
    };
    expect(warm('lease term')).toBe(10 * parts.length * ITEMS.filter((item) => /lease term/i.test(item.t)).length);
    for (const query of ['a', 'the', 'le', 'for']) warm(query);
  });
});

it('enumerates the question and finding maps once in cross-deal search', async () => {
  const work = pc('PC A', 'adoe');
  await work.store.boot();
  const dealIds = await Promise.all(['One', 'Two', 'Three'].map((name) => deal(work, name)));
  const state = work.store.get();
  const scans = { questions: 0, findings: 0 };
  const counted = <T extends object>(records: T, key: keyof typeof scans) => new Proxy(records, {
    ownKeys(target) {
      scans[key]++;
      return Reflect.ownKeys(target);
    },
  });
  const questions: typeof state.questions = {};
  const findings: typeof state.findings = {};
  for (const dealId of dealIds) {
    for (let index = 0; index < 2000; index++) {
      const id = `${dealId}-${index}`;
      questions[id] = { id, dealId, n: 2000 - index, text: 'Lease question', response: '' } as typeof questions[string];
      findings[id] = {
        id, dealId, title: 'Lease finding', detail: '', raisedAt: '', sources: [],
      } as unknown as typeof findings[string];
    }
  }
  const hits = allHits({
    ...state, questions: counted(questions, 'questions'), findings: counted(findings, 'findings'),
  }, 'lease');
  expect(hits.filter((hit) => hit.kind === 'question')).toHaveLength(6000);
  expect(hits.filter((hit) => hit.kind === 'finding')).toHaveLength(6000);
  expect(scans).toEqual({ questions: 1, findings: 1 });
});
