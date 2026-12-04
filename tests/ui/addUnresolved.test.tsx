import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { CreateFinding } from '../../src/app/commands/findings';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { StoreContext } from '../../src/ui/hooks';
import { deal, make } from '../app/importKit';

it('keeps the previous selection when saving unresolved choices is refused', async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  initializeKeptText(new MemoryLocal());
  const { AddUnresolvedDialog } = await import('../../src/ui/addUnresolved');
  const { store } = make();
  const dealId = await deal(store);
  store.services.ai.checklist = async () => ok([]);
  store.services.ai.phrase = async () => ok(['Provide the consent.']);
  resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Missing consent', workstream: 'Legal' }));
  const screen = document.createElement('div');
  document.body.append(screen);
  try {
    await act(() => render(
      <StoreContext.Provider value={store}><AddUnresolvedDialog dealId={dealId} /></StoreContext.Provider>,
      screen,
    ));
    const checkbox = () => screen.querySelector<HTMLInputElement>('#au-list input[type=checkbox]')!;
    const count = () => screen.querySelector('#au-count')?.textContent;
    await vi.waitFor(() => expect(count()).toBe('1 question'));
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    const toggle = () => act(async () => {
      checkbox().click();
      await dispatch.mock.results.at(-1)?.value;
    });
    await toggle();
    expect(count()).toBe('');
    await toggle();
    expect(count()).toBe('1 question');
    store['set']({ ...store.get(), deals: {} });

    await toggle();

    expect(count()).toBe('1 question');
    expect(checkbox().checked).toBe(true);
  } finally {
    render(null, screen);
    screen.remove();
    vi.unstubAllGlobals();
  }
});
