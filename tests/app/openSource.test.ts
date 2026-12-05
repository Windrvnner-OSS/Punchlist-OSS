import { expect, test } from 'vitest';
import { closeStaleReading, openRecordSource, readingState } from '../../src/app/openSource';
import { deal, make } from './conversationsKit';

test('opens a source on its own when no listed document matches', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const src = { doc: 'Lease.pdf', docId: 'd_1', dealId, loc: 'p. 2', quote: 'Ten years' };
  expect(openRecordSource(store, { kind: 'deal', dealId }, src)).toBe(true);
  expect(store.get().ui.docAside).toMatchObject({ doc: 'Lease.pdf', dealId, loc: 'p. 2', from: 'From the record' });
});

test('refuses a source of a deleted deal', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const src = { doc: 'Lease.pdf', docId: 'd_1', dealId: 'gone', loc: '', quote: '' };
  expect(openRecordSource(store, { kind: 'deal', dealId }, src)).toBe(false);
  expect(store.get().ui.docAside).toBeFalsy();
});

test('reading is stale once its deal is gone or its listed index disappears, and closing clears it', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const scope = { kind: 'deal', dealId } as const;
  store.ui({ doc: 5, docAside: null });
  const stale = readingState(store.get(), scope, store.get().deals[dealId]);
  expect(stale.stale).toBe(true);
  closeStaleReading(store, stale.stale);
  expect(store.get().ui.doc).toBeNull();
  const aside = { doc: 'Lease.pdf', docId: 'd_1', dealId: 'gone', loc: '', from: 'From the record', quote: '' };
  store.ui({ doc: null, docAside: aside });
  expect(readingState(store.get(), scope, store.get().deals[dealId]).stale).toBe(true);
  store.ui({ doc: null, docAside: null });
  expect(readingState(store.get(), scope, store.get().deals[dealId]).stale).toBe(false);
});
