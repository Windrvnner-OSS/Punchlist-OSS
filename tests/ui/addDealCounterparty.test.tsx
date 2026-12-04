// @vitest-environment jsdom
import { beforeAll, describe, it, expect } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CreateDeal } from '../../src/app/commands/deals';
import { MemoryLocal } from '../../src/adapters/local';
import { initializeKeptText } from '../../src/app/keptText';
import { StoreContext } from '../../src/ui/hooks';
import { retireWindowCatalog } from '../../src/app/windowCatalog';
import { pc } from '../app/pcs';

// kept text is set up before the dialog's fields load
let AddDealDialog: typeof import('../../src/ui/addDeal').AddDealDialog;
let RemoveDealDialog: typeof import('../../src/ui/addDeal').RemoveDealDialog;
beforeAll(async () => {
  // the modal watches its size; jsdom has no observer
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  initializeKeptText(new MemoryLocal());
  ({ AddDealDialog, RemoveDealDialog } = await import('../../src/ui/addDeal'));
});

// the row cuts a counterparty that no line has room for, so its tooltip carries the whole name (#1436)
describe('Add Deal row with a long counterparty', () => {
  it('shows the whole counterparty in its tooltip', async () => {
    const { store } = pc('Add deal tooltip', 'reviewer');
    await store.boot();
    const counterparty = `Northwind ${'Infrastructure Holdings and Affiliated Companies '.repeat(12)}`.trim();
    expect((await store.dispatch(CreateDeal, { name: 'Kestrel', folders: [], counterparty })).ok).toBe(true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    await act(() => {
      render(<StoreContext.Provider value={store}><AddDealDialog /></StoreContext.Provider>, host);
    });
    const shown = document.querySelector('.addrow .cp') as HTMLElement;
    expect(shown.textContent).toBe(counterparty);
    expect(shown.title).toBe(counterparty);
  });
});

it('warns when the window refuses to open a deal removal receipt', async () => {
  const { store } = pc('Remove deal', 'reviewer');
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Kestrel', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  store.ui({ removeDeal: dealId });
  retireWindowCatalog(store);
  const host = document.body.appendChild(document.createElement('div'));
  try {
    await act(async () => {
      render(<StoreContext.Provider value={store}><RemoveDealDialog dealId={dealId} /></StoreContext.Provider>, host);
    });
    expect(store.get().ui.removeDeal).toBeNull();
    expect(store.get().ui.toasts.at(-1)?.text).toBe('Catalog session is no longer available');
  } finally {
    render(null, host);
    host.remove();
    await store.quiesce();
  }
});
