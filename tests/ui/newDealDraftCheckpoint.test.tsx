// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeAll, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { readDealFolder } from '../../src/app/dealFolders';
import { initializeKeptText, readKeptDraft } from '../../src/app/keptText';
import { ok } from '../../src/domain/result';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { StoreContext } from '../../src/ui/hooks';
import { useNewDealDraft } from '../../src/ui/useNewDealDraft';
import { pc } from '../app/pcs';

const local = new MemoryLocal();
beforeAll(() => initializeKeptText(local));

it.each([false, true])('persists a late New deal folder before the keeper delay (closing: %s)', async (closing) => {
  const { store } = pc('New deal', 'reviewer');
  const nd = { name: closing ? 'Closing portfolio' : 'Open portfolio', folders: [], busy: false, error: '' };
  const path = 'D:/Transactions/Financing';
  const host = document.createElement('div');
  let kept!: ReturnType<typeof useNewDealDraft>;
  function Form() {
    kept = useNewDealDraft({ nd, path: '', restore: () => {}, read: async () => {} });
    return null;
  }
  const scanned = { files: 12, size: '4 MB' };
  let finish!: () => void;
  vi.spyOn(store.services.docs, 'scanFolder').mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve(ok(scanned));
  }));
  act(() => render(<StoreContext.Provider value={store}><Form /></StoreContext.Provider>, host));
  let reading!: Promise<unknown>;
  act(() => { reading = readDealFolder(store, kept.draft, nd, path); });
  act(() => {
    kept.keepNow(nd, path);
    render(null, host);
  });
  if (closing) await store.quiesce();
  finish();
  await reading;
  expect(readKeptDraft(local.read(KEPT_TEXT_KEY), 'new-deal', 'new')).toMatchObject({
    name: nd.name, folders: [{ path, label: 'Financing', ...scanned }], reading: [],
  });
});
