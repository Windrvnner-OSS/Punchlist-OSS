// ListDocuments and GetDocument: the documents a deal's findings cite, paged and read by id (#1616).
import { describe, expect, it } from 'vitest';
import { GetDocument, ListDocuments } from '../../src/app/actions/readDocuments';
import { CATALOG } from '../../src/app/catalog';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { dealFindings } from '../../src/app/state';
import { emptyDeal, make, refusal } from './dealKit';

type Made = ReturnType<typeof make>;
const list = (made: Made, deal: string, page?: number) =>
  ListDocuments.run(made.store, ListDocuments.input.parse({ deal, page }));
const get = (made: Made, deal: string, document: string) =>
  GetDocument.run(made.store, GetDocument.input.parse({ deal, document }));

const cite = (docId: string, doc: string) => ({ docId, doc, loc: 'p. 1' });

/** a finding of the deal that cites the given documents, and its id */
async function finding(made: Made, dealId: string, title: string, ...sources: ReturnType<typeof cite>[]) {
  await made.store.dispatch(CreateFinding, { dealId, title, workstream: 'Legal', sources }, { quiet: true });
  return dealFindings(made.store.get(), dealId).find((row) => row.title === title)!.id;
}

describe('the document read actions', () => {
  it('are in the catalog, say cited, and refuse empty inputs', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListDocuments');
    expect(names).toContain('GetDocument');
    expect(ListDocuments.description).toContain('cited');
    expect(GetDocument.input.safeParse({ deal: 'd', document: '' }).success).toBe(false);
    expect(ListDocuments.input.safeParse({ deal: 'd', page: 0 }).success).toBe(false);
  });
});

describe('ListDocuments', () => {
  it('lists each cited document once with the findings that cite it', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    const a = await finding(made, dealId, 'One', cite('d1', 'A.pdf'), cite('d2', 'B.pdf'));
    const b = await finding(made, dealId, 'Two', cite('d1', 'A.pdf'));
    const c = await finding(made, dealId, 'Three', cite('d2', 'B.pdf'), cite('d2', 'B.pdf'));
    const result = await list(made, dealId);
    const inListOrder = (...ids: string[]) =>
      dealFindings(made.store.get(), dealId).map((row) => row.id).filter((id) => ids.includes(id));
    expect(result.ok && result.value.items).toEqual([
      { docId: 'd1', doc: 'A.pdf', findings: inListOrder(a, b) },
      { docId: 'd2', doc: 'B.pdf', findings: inListOrder(a, c) },
    ]);
  });

  it('lists a document id cited under two names once, with the first name seen', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'Old name.pdf'));
    await finding(made, dealId, 'Two', cite('d1', 'New name.pdf'));
    const result = await list(made, dealId);
    const inListOrder = dealFindings(made.store.get(), dealId);
    const firstName = inListOrder[0].sources[0].doc; // the name of the first finding the list walks
    expect(result.ok && result.value.items).toEqual([
      { docId: 'd1', doc: firstName, findings: inListOrder.map((row) => row.id) },
    ]);
  });

  it('sorts by name and then id, whatever order the findings cite them in', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    await finding(
      made, dealId, 'One',
      cite('z1', 'Zeta.pdf'), cite('b2', 'Same.pdf'), cite('b1', 'Same.pdf'), cite('a1', 'Alpha.pdf'),
    );
    const result = await list(made, dealId);
    const order = result.ok ? result.value.items.map((row) => row.docId) : [];
    expect(order).toEqual(['a1', 'b1', 'b2', 'z1']);
  });

  it('orders numbers in names as numbers, as the app sorts names', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'Doc 10.pdf'), cite('d2', 'Doc 9.pdf'));
    const result = await list(made, dealId);
    expect(result.ok && result.value.items.map((row) => row.doc)).toEqual(['Doc 9.pdf', 'Doc 10.pdf']);
  });

  it('pages 60 cited documents as 25, 25 and 10', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    const cited = Array.from({ length: 60 }, (_, i) => cite(`d${i}`, `Doc ${String(i).padStart(2, '0')}.pdf`));
    await finding(made, dealId, 'Many', ...cited);
    const sizes = [];
    for (const page of [1, 2, 3]) {
      const result = await list(made, dealId, page);
      sizes.push(result.ok ? result.value.items.length : -1);
    }
    expect(sizes).toEqual([25, 25, 10]);
  });
});

describe('GetDocument', () => {
  it('reads a cited document by its id', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    const id = await finding(made, dealId, 'One', cite('d1', 'A.pdf'));
    const result = await get(made, dealId, 'd1');
    expect(result.ok && result.value).toEqual({ docId: 'd1', doc: 'A.pdf', findings: [id] });
  });

  it('does not find an unknown id or one cited only in another deal', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'A.pdf'));
    await made.store.dispatch(CreateDeal, { name: 'Other', folders: [] });
    const other = Object.values(made.store.get().deals).find((deal) => deal.id !== dealId)!.id;
    await finding(made, other, 'Elsewhere', cite('d9', 'Z.pdf'));
    expect(refusal(await get(made, dealId, 'd9'))?.kind).toBe('notFound');
    expect(refusal(await get(made, dealId, 'nope'))?.kind).toBe('notFound');
  });
});
