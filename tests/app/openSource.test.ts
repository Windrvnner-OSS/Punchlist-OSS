import { expect, test } from 'vitest';
import { openRecordSource } from '../../src/app/openSource';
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
