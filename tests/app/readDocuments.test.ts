// ListDocuments and GetDocument: every document of a deal's data room, paged and read by id (#1616).
import { describe, expect, it } from 'vitest';
import { GetDocument, ListDocuments } from '../../src/app/actions/readDocuments';
import { CATALOG } from '../fixtures/catalogEntries';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { dealFindings } from '../../src/app/state';
import { control } from '../../src/control';
import type { DocListing, DocPlaceRef } from '../../src/ports';
import { emptyDeal, make, refusal } from './dealKit';

type Made = ReturnType<typeof make>;
const list = (made: Made, deal: string, page?: number) =>
  ListDocuments.run(made.store, ListDocuments.input.parse({ deal, page }));
const get = (made: Made, deal: string, document: string) =>
  GetDocument.run(made.store, GetDocument.input.parse({ deal, document }));

const listed = (docId: string, name: string, folder = 'Legal'): DocListing => ({ docId, name, folder });
/** a deal whose backend lists the given documents */
const withList = (...documents: DocListing[]) =>
  make({ docs: { list: async () => ({ ok: true, value: documents }) } });

const cite = (docId: string, doc: string) => ({ docId, doc, loc: 'p. 1' });

/** a finding of the deal that cites the given documents, and its id */
async function finding(made: Made, dealId: string, title: string, ...sources: ReturnType<typeof cite>[]) {
  await made.store.dispatch(CreateFinding, { dealId, title, workstream: 'Legal', sources }, { quiet: true });
  return dealFindings(made.store.get(), dealId).find((row) => row.title === title)!.id;
}

describe('the document read actions', () => {
  it('are in the catalog, say every document in the data room, and refuse empty inputs', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListDocuments');
    expect(names).toContain('GetDocument');
    expect(ListDocuments.description).toContain('every document in a deal');
    expect(ListDocuments.description).not.toContain('cited');
    expect(GetDocument.description).not.toContain('cited');
    expect(GetDocument.input.safeParse({ deal: 'd', document: '' }).success).toBe(false);
    expect(ListDocuments.input.safeParse({ deal: 'd', page: 0 }).success).toBe(false);
  });
});

describe('ListDocuments', () => {
  it('lists each cited document once with the findings that cite it', async () => {
    const made = withList();
    const dealId = await emptyDeal(made);
    const a = await finding(made, dealId, 'One', cite('d1', 'A.pdf'), cite('d2', 'B.pdf'));
    const b = await finding(made, dealId, 'Two', cite('d1', 'A.pdf'));
    const c = await finding(made, dealId, 'Three', cite('d2', 'B.pdf'), cite('d2', 'B.pdf'));
    const result = await list(made, dealId);
    const inListOrder = (...ids: string[]) =>
      dealFindings(made.store.get(), dealId).map((row) => row.id).filter((id) => ids.includes(id));
    expect(result.ok && result.value.items).toMatchObject([
      { docId: 'd1', doc: 'A.pdf', findings: inListOrder(a, b) },
      { docId: 'd2', doc: 'B.pdf', findings: inListOrder(a, c) },
    ]);
  });

  it('lists a document id cited under two names once, with the first name seen', async () => {
    const made = withList();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'Old name.pdf'));
    await finding(made, dealId, 'Two', cite('d1', 'New name.pdf'));
    const result = await list(made, dealId);
    const inListOrder = dealFindings(made.store.get(), dealId);
    const firstName = inListOrder[0].sources[0].doc; // the name of the first finding the list walks
    expect(result.ok && result.value.items).toMatchObject([
      { docId: 'd1', doc: firstName, findings: inListOrder.map((row) => row.id) },
    ]);
  });

  it('sorts by name and then id, whatever order the findings cite them in', async () => {
    const made = withList();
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
    const made = withList();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'Doc 10.pdf'), cite('d2', 'Doc 9.pdf'));
    const result = await list(made, dealId);
    expect(result.ok && result.value.items.map((row) => row.doc)).toEqual(['Doc 9.pdf', 'Doc 10.pdf']);
  });

  it('pages two full search pages and a part page of cited documents', async () => {
    const made = withList();
    const dealId = await emptyDeal(made);
    const full = control.limits.searchPage;
    const rest = 10;
    const total = full * 2 + rest;
    const cited = Array.from({ length: total }, (_, i) => cite(`d${i}`, `Doc ${String(i).padStart(2, '0')}.pdf`));
    await finding(made, dealId, 'Many', ...cited);
    const sizes = [];
    for (const page of [1, 2, 3]) {
      const result = await list(made, dealId, page);
      sizes.push(result.ok ? result.value.items.length : -1);
    }
    expect(sizes).toEqual([full, full, rest]);
  });
});

describe('ListDocuments over the list', () => {
  it('pages 2,000 listed documents by the search page, the page after the last empty', async () => {
    const all = Array.from({ length: 2000 }, (_, i) => listed(`d${i}`, `Doc ${String(i).padStart(4, '0')}.pdf`));
    const made = withList(...all);
    const dealId = await emptyDeal(made);
    const last = Math.ceil(2000 / control.limits.searchPage);
    const final = await list(made, dealId, last);
    const after = await list(made, dealId, last + 1);
    expect(final.ok && final.value.items.length).toBe(2000 - (last - 1) * control.limits.searchPage);
    expect(after.ok && after.value.items).toEqual([]);
  });

  it('returns a listed document no finding cites, with its folder and no findings', async () => {
    const made = withList({ ...listed('d1', 'A.pdf', 'Attachments'), pages: 4 });
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(result.ok && result.value.items).toMatchObject([
      { docId: 'd1', doc: 'A.pdf', folder: 'Attachments', pages: 4, findings: [] },
    ]);
  });

  it('returns what a document was rejected with, exactly as the service said it (#1661)', async () => {
    const unreadable = {
      at: '2026-12-06T10:00:00Z', error: 'Provider rejected A.pdf: damaged', service: 'claude',
    };
    const made = withList({ ...listed('d1', 'A.pdf', 'Vdr'), unreadable }, listed('d2', 'B.pdf', 'Vdr'));
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(result.ok && result.value.items).toMatchObject([{ docId: 'd1', unreadable }, { docId: 'd2' }]);
    expect(result.ok && result.value.items[1]).not.toHaveProperty('unreadable');
  });

  it('lists a document two findings cite with both ids once', async () => {
    const made = withList(listed('d1', 'A.pdf'));
    const dealId = await emptyDeal(made);
    const a = await finding(made, dealId, 'One', cite('d1', 'A.pdf'));
    const b = await finding(made, dealId, 'Two', cite('d1', 'A.pdf'), cite('d1', 'A.pdf'));
    const result = await list(made, dealId);
    const ids = dealFindings(made.store.get(), dealId).map((row) => row.id).filter((id) => [a, b].includes(id));
    expect(result.ok && result.value.items[0].findings).toEqual(ids);
  });

  it('adds a cited document the list lacks, with its citation name and no folder', async () => {
    const made = withList(listed('d1', 'A.pdf'));
    const dealId = await emptyDeal(made);
    const id = await finding(made, dealId, 'One', cite('d2', 'Gone.pdf'));
    const result = await list(made, dealId);
    expect(result.ok && result.value.items).toMatchObject([
      { docId: 'd1', doc: 'A.pdf', folder: 'Legal', findings: [] },
      { docId: 'd2', doc: 'Gone.pdf', findings: [id] },
    ]);
  });

  it('lists one id under two names once, the name of the list winning', async () => {
    const made = withList(listed('d1', 'Listed.pdf'));
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'Cited.pdf'));
    const result = await list(made, dealId);
    expect(result.ok && result.value.items.map((row) => row.doc)).toEqual(['Listed.pdf']);
  });

  it('sorts listed names as numbers and breaks a tie by id', async () => {
    const made = withList(listed('b', 'Doc 10.pdf'), listed('z', 'Same.pdf'), listed('a', 'Same.pdf'),
      listed('c', 'Doc 9.pdf'));
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(result.ok && result.value.items.map((row) => row.docId)).toEqual(['c', 'b', 'a', 'z']);
  });

  it('is rejected when the backend does not list', async () => {
    const made = make({ docs: { list: undefined } });
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(refusal(result)).toMatchObject({ kind: 'rejected', message: 'The backend does not offer this' });
  });

  it('fails with the text of a list that throws', async () => {
    const made = make({ docs: { list: async () => { throw new Error('index offline'); } } });
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(refusal(result)).toMatchObject({ kind: 'failed', message: expect.stringContaining('index offline') });
  });

  it('passes on the failure of a list that returns one', async () => {
    const error = { kind: 'unreachable', message: 'The backend could not be reached' } as const;
    const made = make({ docs: { list: async () => ({ ok: false, error }) } });
    const dealId = await emptyDeal(made);
    const result = await list(made, dealId);
    expect(refusal(result)).toEqual(error);
  });
});

describe('GetDocument', () => {
  it('reads a listed document no finding cites', async () => {
    const made = withList(listed('d1', 'A.pdf'));
    const dealId = await emptyDeal(made);
    const result = await get(made, dealId, 'd1');
    expect(result.ok && result.value).toMatchObject({ docId: 'd1', doc: 'A.pdf', folder: 'Legal', findings: [] });
  });

  it('reads a cited document by its id', async () => {
    const made = withList();
    const dealId = await emptyDeal(made);
    const id = await finding(made, dealId, 'One', cite('d1', 'A.pdf'));
    const result = await get(made, dealId, 'd1');
    expect(result.ok && result.value).toMatchObject({ docId: 'd1', doc: 'A.pdf', findings: [id] });
  });

  it('does not find an unknown id or one cited only in another deal', async () => {
    const made = withList();
    const dealId = await emptyDeal(made);
    await finding(made, dealId, 'One', cite('d1', 'A.pdf'));
    await made.store.dispatch(CreateDeal, { name: 'Other', folders: [] });
    const other = Object.values(made.store.get().deals).find((deal) => deal.id !== dealId)!.id;
    await finding(made, other, 'Elsewhere', cite('d9', 'Z.pdf'));
    expect(refusal(await get(made, dealId, 'd9'))?.kind).toBe('notFound');
    expect(refusal(await get(made, dealId, 'nope'))?.kind).toBe('notFound');
  });
});

it('reads a departed document by id with its last name, place and local presence', async () => {
  const docId = 'departed';
  const departed: DocListing = {
    ...listed(docId, 'Agreement.pdf'),
    state: { present: false, read: { kind: 'read' } },
  };
  const places: DocPlaceRef[] = [{ name: 'Agreement.pdf', folder: 'Legal', gone: true }];
  const made = make({ docs: {
    list: async (_dealId, includeGone) => ({ ok: true, value: includeGone === docId ? [departed] : [] }),
    places: async () => ({ ok: true, value: places }),
  } });
  const dealId = await emptyDeal(made);
  expect(await list(made, dealId)).toMatchObject({ ok: true, value: { items: [] } });
  expect(await get(made, dealId, docId)).toMatchObject({
    ok: true, value: { docId, doc: departed.name, state: departed.state, places },
  });
});
