// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { setSettledPick, uncheckedSettledPicks } from '../../src/app/closeSettledPicks';
import { retireWindowCatalog } from '../../src/app/windowCatalog';
import { CloseSettledDialog } from '../../src/ui/closeSettled';
import { StoreContext } from '../../src/ui/hooks';
import { largeDeal, make } from '../app/dealKit';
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
const button = (host: HTMLElement, selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const inAct = (work: () => unknown) => act(async () => { await work(); });

async function bigDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  return { store: made.store, dealId };
}

async function mount(store: ReturnType<typeof make>['store'], view: preact.ComponentChild) {
  await act(() => render(<StoreContext.Provider value={store}>{view}</StoreContext.Provider>, host));
  return host;
}

it('keeps refusing, with Retry shown, once the session retires while a mounted review awaits its receipt', async () => {
  const { store, dealId } = await bigDeal();
  store.ui({ dialog: { kind: 'closeSettled', dealId } });
  const refresh = deferred<void>();
  vi.spyOn(store, 'refreshChecklist').mockReturnValueOnce(refresh.promise);
  const host = await mount(store, <CloseSettledDialog dealId={dealId} />);
  retireWindowCatalog(store);
  await inAct(() => refresh.resolve());
  await vi.waitFor(() => expect(host.querySelector('#cs-failed')?.textContent).toMatch(/no longer available/));
  await inAct(() => button(host, '#cs-retry').click());
  // #1739: A retired window never gets a fresh session, so Retry is refused again and nothing is written.
  await vi.waitFor(() => expect(host.querySelector('#cs-failed')?.textContent).toMatch(/no longer available/));
  expect(host.querySelector('.phrow')).toBeNull();
});
it('keeps a replacement dialog when a Close Settled write is already admitted', async () => {
  const { store, dealId } = await bigDeal();
  const question = await createSettledQuestion(store, dealId);
  store.ui({ dialog: { kind: 'closeSettled', dealId } });
  const host = await mount(store, <CloseSettledDialog dealId={dealId} />);
  await vi.waitFor(() => expect(button(host, '#cs-go').disabled).toBe(false));

  const entered = deferred<void>();
  const resume = deferred<void>();
  const repo = store.services.repo;
  const transact = repo.transaction.bind(repo);
  vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
    if (tx.writes.some(({ kind, id }) => kind === 'question' && id === question.id)) {
      entered.resolve();
      await resume.promise;
    }
    return transact(tx);
  });
  await inAct(() => button(host, '#cs-go').click());
  await entered.promise;
  const replacement = { kind: 'deleted' as const, dealId };
  await inAct(() => store.ui({ dialog: replacement }));
  setSettledPick(store, dealId, question.id, false);
  await inAct(() => resume.resolve());
  await vi.waitFor(() => expect(store.get().questions[question.id].status).toBe('closed'));
  await vi.waitFor(() => expect(button(host, '#cs-go').disabled).toBe(true));
  expect(store.get().ui.dialog).toBe(replacement);
  expect(uncheckedSettledPicks(store, dealId).has(question.id)).toBe(true);
  expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Undo')).toBe(true);
});

async function createSettledQuestion(store: ReturnType<typeof make>['store'], dealId: string) {
  const row = {
    id: 'policy', text: 'Insurance policy', result: 'satisfied' as const, docs: [],
    sources: [{ docId: 'policy-doc', doc: 'Policy.pdf', loc: 'p. 1' }],
  };
  store.services.ai.checklist = async () => ({ ok: true, value: [row] });
  await store.refreshChecklist(dealId);
  const command = store.commandNamed('CreateQuestion')!;
  await store.dispatch(command, { dealId, text: 'Is it insured?', linkedItem: row.id });
  return Object.values(store.get().questions).find(({ text }) => text === 'Is it insured?')!;
}

it.each([false, true])('submits the checkbox value %s before the next paint', async (checked) => {
  const { store, dealId } = await bigDeal();
  const question = await createSettledQuestion(store, dealId);
  if (checked) {
    await store.dispatch(store.commandNamed('CreateQuestion')!, {
      dealId, text: 'Does the policy cover this?', linkedItem: 'policy',
    });
    setSettledPick(store, dealId, question.id, false);
  }
  store.ui({ dialog: { kind: 'closeSettled', dealId } });
  const host = await mount(store, <CloseSettledDialog dealId={dealId} />);
  const go = button(host, '#cs-go');
  await vi.waitFor(() => expect(go.disabled).toBe(false));
  const checkbox = host.querySelector<HTMLInputElement>('#cs-list input')!;
  expect(checkbox.checked).toBe(!checked);
  await inAct(() => {
    checkbox.click();
    go.click();
  });
  if (!checked) await vi.waitFor(() => expect(host.querySelector('#cs-count')?.textContent).toBe('0 questions'));
  await vi.waitFor(() => expect(store.get().questions[question.id].status).toBe(checked ? 'closed' : 'open'));
});
