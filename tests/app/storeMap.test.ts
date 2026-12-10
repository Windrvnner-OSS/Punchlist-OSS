import { expect, it, vi } from 'vitest';
import { storeMap } from '../../src/app/storeMap';
import { startIndexing } from '../../src/app/indexing';
import { keepUnseen } from '../../src/app/recovered';
import { fail, ok, rejected } from '../../src/domain/result';
import type { Store } from '../../src/app/store';
import { emptyDeal, make } from './dealKit';

it('isolates 300 string-keyed slots across stores and independent maps', () => {
  const first = make().store;
  const second = make().store;
  const timestamps = storeMap<number>();
  const notices = storeMap<number>();
  const slots = timestamps(first);
  const deals = Array.from({ length: 300 }, (_, index) => [`deal-${index + 1}`, index] as const);
  for (const [dealId, index] of deals) {
    slots.set(dealId, index);
    timestamps(second).set(dealId, index + 300);
    notices(first).set(dealId, index + 600);
  }

  expect([...timestamps(first)]).toEqual(deals);
  slots.delete('deal-1');
  expect(timestamps(first).size).toBe(299);
  expect(timestamps(second).size).toBe(300);
  expect(timestamps(second).get('deal-1')).toBe(300);
  expect(notices(first).size).toBe(300);
  expect(notices(first).get('deal-1')).toBe(600);
});

it('reuses a supplied backing map and starts fresh after teardown', () => {
  const { store } = make();
  const backing = new WeakMap<Store, Map<string, string>>();
  const original = new Map([['copy', 'original']]);
  backing.set(store, original);
  const copies = storeMap<string>(backing);

  expect(copies(store)).toBe(original);
  backing.delete(store);
  expect(copies(store).size).toBe(0);
  expect(backing.get(store)).toBe(copies(store));
});

it('keeps a failed recovery notice and clears it on success after the retry interval', async () => {
  let now = 0;
  const deal = {
    dealId: 'original', name: 'Supply agreement', by: 'Other account', from: 'Other PC',
    at: '2026-12-10T00:00:00.000Z', changes: 1,
  };
  const recover = vi.fn()
    .mockResolvedValueOnce(fail(rejected('Copy refused')))
    .mockResolvedValueOnce(fail(rejected('Copy still refused')))
    .mockResolvedValueOnce(ok({ dealId: 'copy', ids: {} }));
  const visible = new Map<number, string>();
  let nextId = 0;
  const toast = vi.fn((text: string) => {
    const id = nextId++;
    visible.set(id, text);
    return id;
  });
  const dismissToast = vi.fn((id: number) => visible.delete(id));
  const keepNotice = vi.fn();
  const tookCopy = vi.fn();
  const store = {
    services: { repo: { recover } },
    get: () => ({ boot: { stage: 'ready' }, user: { name: 'Local account' }, deals: {} }),
    now: () => now,
    loadConversations: async () => ok(undefined),
    after: vi.fn(),
    toast,
    dismissToast,
    keepNotice,
    tookCopy,
  } as unknown as Store;

  await keepUnseen(store, [deal]);
  expect(visible.get(0)).toEqual(expect.stringContaining('trying again'));
  now = 29_999;
  await keepUnseen(store, [deal]);
  expect(recover).toHaveBeenCalledTimes(1);
  now = 30_000;
  await keepUnseen(store, [deal]);
  expect(recover).toHaveBeenCalledTimes(2);
  expect(toast).toHaveBeenCalledOnce();
  expect(dismissToast).not.toHaveBeenCalled();
  expect(visible.get(0)).toEqual(expect.stringContaining('trying again'));

  now = 60_000;
  await keepUnseen(store, [deal]);
  expect(dismissToast.mock.calls).toEqual([[0]]);
  expect(visible.size).toBe(0);
  expect(tookCopy).toHaveBeenCalledWith('original', 'copy', {});
  expect(keepNotice).toHaveBeenCalledOnce();
});

it('keeps the action for a shared indexing failure and replaces it for a fresh failure', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const folders = [{
    path: '/diligence/retired-room', label: 'Retired room', files: 300, size: '1 GB', indexed: 0, reviewed: 0,
  }];
  const notices = () => store.get().ui.toasts.filter(({ text }) => text === 'Couldn’t start indexing');
  const toast = vi.spyOn(store, 'toast');
  const [first, shared] = await Promise.all([
    startIndexing(store, dealId, folders),
    startIndexing(store, dealId, folders),
  ]);
  expect(first?.ok).toBe(false);
  expect(shared).toBe(first);
  expect(toast).toHaveBeenCalledOnce();
  const [notice] = notices();
  expect(notice.action?.label).toBe('Retry Now');

  expect(await startIndexing(store, dealId, folders)).not.toBe(first);
  expect(toast).toHaveBeenCalledTimes(2);
  expect(notices()).toHaveLength(1);
  expect(notices()[0].action?.label).toBe('Retry Now');
  expect(notices()[0].action?.intentId).not.toBe(notice.action?.intentId);
});
