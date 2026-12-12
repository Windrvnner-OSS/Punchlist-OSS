// @vitest-environment node
// Reading a cited page is an action: it always reads the page and returns it as data (#1629).
import { nestedCause } from '../fixtures/nestedFailure';
import { pageKeyFor } from '../../src/app/conversations';
import { fail, notFound } from '../../src/domain/result';
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { ReadCitedPage } from '../../src/app/actions/readCitedPage';
import { mockDocId } from '../adapters/mocks';
import { make } from './dealKit';
import { CreateDeal } from '../../src/app/commands/deals';

const DOC = 'Credit agreement (draft 1).pdf';

async function dealWithCitation(overrides: Parameters<typeof make>[0] = {}) {
  const made = make(overrides);
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const input = { dealId, doc: DOC, docId: mockDocId(dealId, DOC), loc: 'p. 7' };
  return { ...made, dealId, input };
}

describe('the read cited page action', () => {
  it('is in the catalog as an action the window reads pages through', () => {
    const found = CATALOG.find((entry) => entry.name === 'ReadCitedPage');
    expect(found).toBe(ReadCitedPage);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('returns the page cited by its location', async () => {
    const { store, input } = await dealWithCitation();
    const result = await ReadCitedPage.run(store, input);
    expect(result.ok && result.value).toMatchObject({ kind: 'pdf', page: 7 });
  });

  it('returns the first page when the location is empty', async () => {
    const { store, input } = await dealWithCitation();
    expect(ReadCitedPage.input.safeParse({ ...input, loc: '' }).success).toBe(true);
    const result = await ReadCitedPage.run(store, { ...input, loc: '' });
    expect(result.ok && result.value).toMatchObject({ kind: 'pdf', page: 1 });
  });

  it('keeps the cell before a note in the demo workbook', async () => {
    const { store, dealId } = await dealWithCitation();
    const doc = 'Capex.xlsx';
    const docId = mockDocId(dealId, doc);
    const result = await ReadCitedPage.run(store, { dealId, doc, docId, loc: 'Capex!B27 · clause 3' });
    expect(result).toMatchObject({ ok: true, value: { kind: 'sheet', cell: 'B27' } });
  });

  it('uses the cell before a note even when the note mentions another address', async () => {
    const { store, dealId } = await dealWithCitation();
    const doc = 'Capex.xlsx';
    const docId = mockDocId(dealId, doc);
    const read = (loc: string) => ReadCitedPage.run(store, { dealId, doc, docId, loc });
    expect(await read('A!B1 · C!A1')).toMatchObject({ ok: true, value: { kind: 'sheet', cell: 'B1' } });
    expect(await read("'A!B1 · C'!A1")).toMatchObject({ ok: true, value: { kind: 'sheet', cell: 'A1' } });
    for (const loc of ['', 'Capex']) {
      const result = await read(loc);
      expect(result.ok && result.value).toMatchObject({ kind: 'sheet' });
      expect(result.ok && result.value.kind === 'sheet' && result.value.cell).toBeUndefined();
    }
  });

  it('does not use a page mentioned only in a demo citation note', async () => {
    const { store, input } = await dealWithCitation();
    const result = await ReadCitedPage.run(store, { ...input, loc: 'section 2 · p. 9' });
    expect(result).toMatchObject({ ok: true, value: { kind: 'pdf', page: 1 } });
  });

  it('reads again although the page is already in the store', async () => {
    const { store, input } = await dealWithCitation();
    let reads = 0;
    const read = store.services.docs.page;
    store.services.docs.page = (...args) => { reads++; return read(...args); };
    await ReadCitedPage.run(store, input);
    await ReadCitedPage.run(store, input);
    expect(reads).toBe(2);
  });

  it('hands back the page it already holds, without reading it again, when asked to reuse it', async () => {
    const { store, input } = await dealWithCitation();
    let reads = 0;
    const read = store.services.docs.page;
    store.services.docs.page = (...args) => { reads++; return read(...args); };
    const first = await ReadCitedPage.run(store, { ...input, reuse: true });
    const again = await ReadCitedPage.run(store, { ...input, reuse: true });
    expect(reads).toBe(1);
    expect(again).toEqual(first);
    await ReadCitedPage.run(store, input);
    expect(reads).toBe(2);
  });

  it('reads a page that failed even when asked to reuse', async () => {
    const { store, input, opts } = await dealWithCitation();
    opts.failures = new Set(['pageMissing']);
    await ReadCitedPage.run(store, { ...input, reuse: true });
    opts.failures = new Set();
    const result = await ReadCitedPage.run(store, { ...input, reuse: true });
    expect(result.ok && result.value).toMatchObject({ kind: 'pdf', page: 7 });
  });

  it('refuses a page the service cannot find, with the service text', async () => {
    const { store, input, opts } = await dealWithCitation();
    opts.failures = new Set(['pageMissing']);
    const result = await ReadCitedPage.run(store, input);
    const message = `${DOC} could not be found in the deal’s folders`;
    expect(result).toEqual({ ok: false, error: { kind: 'notFound', message } });
  });

  it('fails with the thrown text when the service throws', async () => {
    const { store, input } = await dealWithCitation();
    store.services.docs.page = async () => { throw new Error('disk gone'); };
    const result = await ReadCitedPage.run(store, input);
    expect(result).toMatchObject({ ok: false, error: { kind: 'failed', message: 'disk gone' } });
  });

  it('is not found for an unknown deal', async () => {
    const { store, input } = await dealWithCitation();
    const result = await ReadCitedPage.run(store, { ...input, dealId: 'missing' });
    expect(result).toEqual({ ok: false, error: { kind: 'notFound', message: 'Deal not found', recordId: 'missing' } });
  });
});

it('caches the complete read failure without calling the document missing', async () => {
  const { store, input } = await dealWithCitation();
  const message = 'Could not read the page';
  const failure = fail({ kind: 'failed', message, cause: nestedCause });
  const key = pageKeyFor(input.dealId, input);
  store.services.docs.page = async () => failure;
  expect(await ReadCitedPage.run(store, input)).toEqual(failure);
  expect(store.get().pages[key]).toEqual({ kind: 'failed', message: `${message} (${nestedCause})` });
  store.services.docs.page = async () => fail(notFound('Document missing'));
  await ReadCitedPage.run(store, input);
  expect(store.get().pages[key]).toEqual({ kind: 'missing', message: 'Document missing' });
});

it('reuses a cached cell across equivalent worksheet citations (#2253)', async () => {
  const { store, dealId, opts } = await dealWithCitation();
  const doc = 'Capex.xlsx';
  const ref = { dealId, doc, docId: mockDocId(dealId, doc), reuse: true };
  const first = await ReadCitedPage.run(store, { ...ref, loc: 'Capex!B27' });
  expect(first).toMatchObject({ ok: true, value: { kind: 'sheet', cell: 'B27' } });
  opts.failures = new Set(['pageMissing']);
  expect(await ReadCitedPage.run(store, { ...ref, loc: "'capex'!$B$27" })).toEqual(first);
  expect(await ReadCitedPage.run(store, { ...ref, loc: 'Capex$!B27' })).toMatchObject({ ok: false });
});
