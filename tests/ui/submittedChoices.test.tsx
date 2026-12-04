// @vitest-environment jsdom
import { openDeleteDeal } from '../../src/app/dealSetup';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { openNewDeal } from '../../src/app/dealFolders';
import { ok } from '../../src/domain/result';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { logOf } from '../../src/app/qaLog';
import { windowCatalog } from '../../src/app/windowCatalog';
import { qaKept } from '../../src/app/state';
import { twoVersions } from '../app/qaLogAppFixture';
import { PlaceKeptDialog } from '../../src/ui/placeKept';
import { ResolveDialog } from '../../src/ui/resolve';
import { FindingOpening, FindingsSection } from '../../src/ui/findings';
import { DeleteDealDialog, NewDealDialog } from '../../src/ui/dialogs';
import { StoreContext, useAppState } from '../../src/ui/hooks';
import { ExportFindingsDialog, ExportQaDialog } from '../../src/ui/transfer';
import { largeDeal, make } from '../app/dealKit';
import { holdRecoveryWrite, recoveryApp, recoveryDeal } from '../app/recoveryKit';
import { deferred } from '../fixtures/deferred';

const host = document.createElement('div');
beforeAll(() => {
  document.body.append(host);
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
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
  const status = kind === 'exportQa' ? '#x-status' : '#fx-status';
  const initial = button(`${status} button.on`);
  const selected = button(`${status} button:last-child`);
  const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
  await act(() => {
    selected.click();
    button(go).click();
    initial.click();
  });
  await entered.promise;
  try {
    expect(selected.classList.contains('on')).toBe(true);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0][0].input).toMatchObject({ status: 'all' });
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

it.each(['log', 'app'] as const)('keeps the %s version selected immediately before submit', async (side) => {
  const { store, dealId, q } = await twoVersions();
  const questionId = q().id;
  store.ui({ dialog: { kind: 'resolveQa', dealId, questionId } });
  await mount(store, <ResolveDialog dealId={dealId} questionId={questionId} />);
  const other = side === 'app' ? 'log' : 'app';
  await act(() => input(`[data-pick="${other}"]`).click());
  expect(button('#rsv-keep').disabled).toBe(false);
  await act(() => {
    input(`[data-pick="${side}"]`).click();
    button('#rsv-keep').click();
  });
  await vi.waitFor(() => expect(qaKept(store.get(), q())).toEqual({}));
  expect(q().response).toBe(side === 'app' ? 'Fabrikam Construction' : 'Contoso');
});

function typeInto(selector: string, text: string) {
  const field = input<HTMLInputElement>(selector);
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

it('saves the latest finding note even before the next paint', async () => {
  const app = make();
  const dealId = await largeDeal(app);
  const { store } = app;
  const finding = Object.values(store.get().findings).find((f) => f.status === 'open')!;
  await mount(store, <FindingOpening dealId={dealId} findingId={finding.id} onOpen={() => {}} />);
  await act(() => button('#f-status').click());
  await act(() => button('.stmenu .mi:nth-child(2)').click());
  await act(() => {
    typeInto('#fnote-text', 'Confirmed with counsel');
    button('#fnote-save').click();
  });
  await vi.waitFor(() => expect(store.get().findings[finding.id]).toMatchObject({
    status: 'closed', note: 'Confirmed with counsel',
  }));
});

it('creates a finding with the latest draft before the next paint', async () => {
  const app = make();
  const dealId = await largeDeal(app);
  const { store } = app;
  await mount(store, <FindingsSection deal={store.get().deals[dealId]} />);
  await act(() => button('#f-new').click());
  await act(() => {
    typeInto('#af-title', 'Original wording');
    const workstream = input<HTMLSelectElement>('#af-ws');
    workstream.value = 'Legal';
    workstream.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(button('#af-create').disabled).toBe(false);
  await act(() => {
    typeInto('#af-title', 'Latest wording');
    button('#af-create').click();
  });
  await vi.waitFor(() => expect(Object.values(store.get().findings).map((f) => f.title))
    .toContain('Latest wording'));
});

it('reads a folder path entered immediately before Add', async () => {
  const { store } = make();
  await store.boot();
  openNewDeal(store);
  await mount(store, <SelectedNewDeal />);
  await act(() => button('#nd-paste').click());
  const scan = vi.spyOn(store.services.docs, 'scanFolder');
  await act(() => {
    typeInto('#nd-path', 'reports');
    button('#nd-addpath').click();
  });
  await vi.waitFor(() => expect(scan).toHaveBeenCalledWith('reports'));
});

it.each([true, false])('checks the live typed name when Enter confirms deletion (%s)', async (matches) => {
  const { store, dealId } = await recoveryDealFixture();
  const name = store.get().deals[dealId].name;
  await openDeleteDeal(store, dealId, { typed: matches ? '' : name, error: '' });
  await mount(store, <DeleteDealDialog />);
  await act(() => {
    typeInto('#dd-name', matches ? name : 'Different');
    input('#dd-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  // #1739: Enter asks the window catalog for the deletion receipt, so the second stage opens after it answers.
  if (matches) await vi.waitFor(() => expect(store.get().ui.deleteDeal?.sure).toBeTruthy());
  else expect(store.get().ui.deleteDeal?.sure).toBeFalsy();
});

async function recoveryDealFixture() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  return { store: app.store, dealId };
}

it('keeps a merged response edit and a field choice made immediately before submit', async () => {
  const { store, dealId, q } = await twoVersions();
  const questionId = q().id;
  const { name, last } = logOf(store, dealId)!;
  const kept = { ...last!.kept, [questionId]: { ...last!.kept[questionId], priority: 'Low' } };
  expect(await store.dispatch(RecordQaLogExport, { dealId, name, last: { ...last!, kept } }))
    .toMatchObject({ ok: true });
  store.ui({ dialog: { kind: 'resolveQa', dealId, questionId } });
  await mount(store, <ResolveDialog dealId={dealId} questionId={questionId} />);
  await act(() => input('#rsv-merge').click());
  await vi.waitFor(() => expect(button('#rsv-keep').disabled).toBe(false));
  expect(button('.rsv-keep .seg button:first-child').getAttribute('aria-pressed')).toBe('true');
  await act(() => {
    typeInto('#rsv-merged', 'Latest merge wording');
    button('.rsv-keep .seg button:last-child').click();
    button('#rsv-keep').click();
  });
  await vi.waitFor(() => expect(q()).toMatchObject({ response: 'Latest merge wording', priority: 'Low' }));
});

it('submits the latest retained workbook row choice before the next paint', async () => {
  const { store } = make();
  const receipt = crypto.randomUUID();
  const confirm = vi.spyOn(windowCatalog(store), 'confirm')
    .mockResolvedValue(ok({ kind: 'action', data: null }));
  const asks = [{ question: 'Which row changed?', cells: [], rows: [{ row: 0, line: 2 }] }];
  await mount(store, <PlaceKeptDialog kind="placeKept" dealId="deal" receipt={receipt} asks={asks} many={false} />);
  await act(() => input('.pklist label:first-child input').click());
  await act(() => {
    input('.pklist label:nth-child(2) input').click();
    button('#pk-go').click();
  });
  expect(confirm).toHaveBeenCalledWith(receipt, { kind: 'placeKept', choices: [-1] });
});
