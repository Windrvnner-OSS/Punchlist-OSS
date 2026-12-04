// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ReadDocumentFile } from '../../src/app/actions/readDocumentFile';
import { ReadSheet } from '../../src/app/actions/readSheet';
import { describeCatalog } from '../../src/app/catalog';
import { CreateDeal } from '../../src/app/commands/deals';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

const ref = { doc: 'Source', docId: 'doc_source' };
const range = { first: 2, last: 3 };

it('forwards source identifiers and options and returns the service result', async () => {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  const file = { path: '/local/source.pdf', pages: 4, page: 3 };
  const sheet = {
    sheet: 'Forecast', sheetNames: ['Forecast'], rowCount: 3, columnCount: 3,
    rectangle: { rows: range, columns: range }, styles: [], cells: [], mergeAnchors: [],
    rowStyles: [], columnStyles: [],
    rowHeights: [], columnWidths: [], merges: [], hiddenRows: [], hiddenColumns: [],
  };
  store.services.docs.readDocumentFile = vi.fn(async () => ok(file));
  store.services.docs.readSheet = vi.fn(async () => ok(sheet));
  const options = { sheet: 'Forecast', rows: range, columns: range, loc: 'Forecast!C3' };

  expect(await ReadDocumentFile.run(store, { dealId, ...ref, page: 3 })).toEqual(ok(file));
  expect(await ReadSheet.run(store, { dealId, ...ref, ...options })).toEqual(ok(sheet));
  expect(store.services.docs.readDocumentFile).toHaveBeenCalledExactlyOnceWith(dealId, ref, 3);
  expect(store.services.docs.readSheet).toHaveBeenCalledExactlyOnceWith(dealId, ref, options);
});

it('refuses missing deals before looking up either document service method', async () => {
  const { store } = make();
  await store.boot();
  const lookup = vi.fn(() => { throw new Error('Unexpected document service lookup'); });
  Object.defineProperties(store.services.docs, {
    readSheet: { get: lookup },
    readDocumentFile: { get: lookup },
  });
  for (const action of [ReadSheet, ReadDocumentFile]) {
    expect(await action.run(store, { dealId: 'missing', ...ref }))
      .toMatchObject({ error: { kind: 'notFound', recordId: 'missing' } });
  }
  expect(lookup).not.toHaveBeenCalled();
});

it('publishes both read schemas to outside callers', () => {
  const entries = describeCatalog('outside');
  const sheet = entries.find(({ name }) => name === 'ReadSheet');
  const file = entries.find(({ name }) => name === 'ReadDocumentFile');
  const describedBound = { description: expect.any(String) };
  const bounds = { properties: { first: describedBound, last: describedBound } };
  expect(sheet).toMatchObject({
    kind: 'action', confirms: false, inputSchema: { properties: { rows: bounds, columns: bounds } },
  });
  expect(file).toMatchObject({
    kind: 'action', confirms: false, inputSchema: { properties: { page: { description: expect.any(String) } } },
  });
});
