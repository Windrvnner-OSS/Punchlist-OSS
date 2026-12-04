// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { openNewDeal } from '../../src/app/dealFolders';
import { ok } from '../../src/domain/result';
import { NewDealDialog } from '../../src/ui/dialogs';
import { StoreContext, useAppState } from '../../src/ui/hooks';
import { ExportFindingsDialog, ExportQaDialog } from '../../src/ui/transfer';
import { largeDeal, make } from '../app/dealKit';
import { holdRecoveryWrite, recoveryApp, recoveryDeal } from '../app/recoveryKit';
import { deferred } from '../fixtures/deferred';

const host = document.createElement('div');
beforeAll(() => {
  document.body.append(host);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
afterEach(() => render(null, host));

const input = <T extends HTMLElement>(selector: string) => host.querySelector<T>(selector)!;
const button = (selector: string) => input<HTMLButtonElement>(selector);

async function mount(store: ReturnType<typeof make>['store'], view: preact.ComponentChild) {
  await act(() => render(<StoreContext.Provider value={store}>{view}</StoreContext.Provider>, host));
}

it.each(['exportQa', 'exportFindings'] as const)('locks %s filters while the save waits', async (kind) => {
  const app = make();
  const dealId = await largeDeal(app);
  const { store } = app;
  const entered = deferred<void>();
  const saved = deferred<void>();
  store.services.fs.save = async () => {
    entered.resolve();
    await saved.promise;
    return ok('saved' as const);
  };
  store.ui({ dialog: { kind, dealId } });
  const dialog = kind === 'exportQa' ? <ExportQaDialog dealId={dealId} /> : <ExportFindingsDialog dealId={dealId} />;
  await mount(store, dialog);
  const go = kind === 'exportQa' ? '#x-go' : '#fx-go';
  await act(() => button(go).click());
  await entered.promise;
  try {
    const controls = [...host.querySelectorAll<HTMLInputElement>('input, select, .seg button')];
    expect(controls.length).toBeGreaterThan(2);
    expect(controls.every((control) => control.matches(':disabled'))).toBe(true);
  } finally {
    await act(() => saved.resolve());
  }
  await vi.waitFor(() => expect(store.get().ui.dialog).toBeNull());
});

function SelectedNewDeal() {
  return useAppState().ui.newDeal ? <NewDealDialog /> : null;
}

it('locks New Deal fields while an admitted create is writing', async () => {
  const app = recoveryApp();
  await recoveryDeal(app);
  const { store } = app;
  openNewDeal(store);
  await mount(store, <SelectedNewDeal />);
  const name = input<HTMLInputElement>('#nd-name');
  await act(() => {
    name.value = 'Admitted deal';
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const write = holdRecoveryWrite(app, (tx) => tx.writes.some(({ kind }) => kind === 'deal'));
  await act(() => button('#nd-create').click());
  await write.entered;
  try {
    expect(name.matches(':disabled')).toBe(true);
  } finally {
    await act(() => write.release());
  }
  await vi.waitFor(() => expect(store.get().ui.newDeal).toBeNull());
});
