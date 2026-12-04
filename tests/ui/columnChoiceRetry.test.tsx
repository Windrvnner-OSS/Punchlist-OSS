// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { windowCatalog } from '../../src/app/windowCatalog';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { MemoryLocal } from '../../src/adapters/local';
import { StoreContext } from '../../src/ui/hooks';
import { MoreMenu } from '../../src/ui/qa';
import { emptyDeal, make } from '../app/dealKit';

it('retries the column choice the person made after a refused write, not the re-rendered box (#1618)', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const host = document.createElement('div');
  document.body.append(host);
  const menu = <MoreMenu dealId={dealId} hasQuestions />;
  await act(() => render(<StoreContext.Provider value={made.store}>{menu}</StoreContext.Provider>, host));
  await act(() => (host.querySelector('#qa-cols') as HTMLButtonElement).click());
  const refused = { ok: false as const, error: { kind: 'failed' as const, message: 'Disk full' } };
  const write = vi.spyOn(MemoryLocal.prototype, 'write').mockReturnValueOnce(refused);
  const priority = host.querySelector('[data-col="priority"]') as HTMLInputElement;
  expect(priority.checked).toBe(true);
  await act(() => priority.click());
  write.mockRestore();
  const retry = made.store.get().ui.toasts.find((toast) => toast.action?.label === 'Retry');
  expect(made.store.get().prefs.hideCols.priority).toBeFalsy();
  const intentId = retry?.action?.intentId;
  expect(intentId).toBeTruthy();
  await act(async () => { await windowCatalog(made.store).dispatch({ name: 'RunNotice', input: { intentId } }); });
  expect(made.store.get().prefs.hideCols.priority).toBe(true);
  render(null, host);
});
