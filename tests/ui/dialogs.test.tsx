// @vitest-environment jsdom
import './keptTextSession';
import { act } from 'preact/test-utils';
import { render } from 'preact';
import { expect, it, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { openDeleteDeal } from '../../src/app/dealSetup';
import { openNewDeal, patchDealForm } from '../../src/app/dealFolders';
import type { Store } from '../../src/app/store';
import { fail, resultValue } from '../../src/domain/result';
import { DeleteDealDialog, NewDealDialog } from '../../src/ui/dialogs';
import { StoreContext } from '../../src/ui/hooks';
import { pc } from '../app/pcs';

function untilUpdate(store: Store, ready: () => boolean) {
  return new Promise<void>((resolve) => {
    const stop = store.subscribe(() => {
      if (!ready()) return;
      stop();
      resolve();
    });
  });
}

it.each(['#dd-next', '#dd-go'])('keeps the delete dialog usable after a failed click on %s', async (button) => {
  const { store, repo } = pc('Delete dialog', 'reviewer');
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Lucerne', folders: [] }));
  const [deal] = Object.values(store.get().deals);
  const host = document.createElement('div');
  document.body.append(host);
  const dialog = () => store.get().ui.deleteDeal;
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  const advance = async () => {
    const advanced = untilUpdate(store, () => !!dialog()?.sure);
    await act(async () => {
      click('#dd-next');
      await advanced;
    });
  };

  try {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    await openDeleteDeal(store, deal.id);
    await act(() => render(<StoreContext.Provider value={store}><DeleteDealDialog /></StoreContext.Provider>, host));
    const input = document.querySelector<HTMLInputElement>('#dd-name')!;
    await act(() => {
      input.value = deal.name;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    if (button === '#dd-go') await advance();

    const message = 'The deal folder could not be reached';
    vi.spyOn(repo, 'checkLocalSeen').mockResolvedValueOnce(fail({ kind: 'unreachable', message }));
    const recovered = untilUpdate(store, () => dialog()?.error === message && !!dialog()?.receipt);
    await act(async () => {
      click(button);
      await recovered;
    });
    expect(document.querySelector('#dd-err')?.textContent).toBe(message);
    expect(document.querySelector<HTMLInputElement>('#dd-name')?.value).toBe(deal.name);
    expect(document.querySelector<HTMLButtonElement>('#dd-next')?.disabled).toBe(false);

    await advance();
    const deleted = untilUpdate(store, () => !dialog());
    await act(async () => {
      click('#dd-go');
      await deleted;
    });
    expect(store.get().deals[deal.id]).toBeUndefined();
  } finally {
    await act(() => render(null, host));
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('returns a refused Create Anyway to the populated New Deal form with the error', async () => {
  const { store, repo } = pc('Twin dialog', 'reviewer');
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Lucerne', counterparty: 'Woodgrove', folders: [] }));
  const host = document.body.appendChild(document.createElement('div'));
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  try {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    openNewDeal(store);
    patchDealForm(store, { name: 'Lucerne', counterparty: 'Woodgrove' });
    await act(() => render(<StoreContext.Provider value={store}><NewDealDialog /></StoreContext.Provider>, host));
    const previewed = untilUpdate(store, () => !store.get().ui.newDeal?.busy);
    await act(async () => {
      click('#nd-create');
      await previewed;
    });
    const message = 'The shared folder cannot be written to';
    const write = vi.spyOn(repo, 'transaction').mockResolvedValueOnce(fail({ kind: 'unreachable', message }));
    const finished = untilUpdate(store, () => !store.get().ui.newDeal?.busy);
    await act(async () => {
      click('#tw-anyway');
      await finished;
    });
    write.mockRestore();
    expect(document.querySelector<HTMLInputElement>('#nd-name')?.value).toBe('Lucerne');
    expect(document.querySelector<HTMLInputElement>('#nd-cp')?.value).toBe('Woodgrove');
    expect(document.querySelector('#nd-err')?.textContent).toBe(message);
    expect(Object.keys(store.get().deals)).toHaveLength(1);
  } finally {
    await act(() => render(null, host));
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await store.quiesce();
  }
});
