// @vitest-environment jsdom
import { beforeAll, describe, it, expect } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { CreateDeal } from '../../src/app/commands/deals';
import { MemoryLocal } from '../../src/adapters/local';
import { initializeKeptText } from '../../src/app/keptText';
import { StoreContext } from '../../src/ui/hooks';
import { pc } from '../app/pcs';

// kept text is set up before the dialog's fields load
let AddDealDialog: typeof import('../../src/ui/addDeal').AddDealDialog;
beforeAll(async () => {
  // the modal watches its size; jsdom has no observer
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  initializeKeptText(new MemoryLocal());
  AddDealDialog = (await import('../../src/ui/addDeal')).AddDealDialog;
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
