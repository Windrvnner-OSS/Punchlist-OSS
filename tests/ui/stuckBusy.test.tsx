// @vitest-environment jsdom
// A screen's busy flag ends when the app function it awaited rejects: the control is enabled again, the same action
// works on the next click, and a newer call's flag is kept (#1633).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { useLayoutEffect } from 'preact/hooks';
import './keptTextSession';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { initializeKeptImports, keptImportsReady } from '../../src/app/keptImports';
import { sendSave } from '../../src/app/saveOut';
import { StoreContext } from '../../src/ui/hooks';
import { useSaveOut } from '../../src/ui/saveOut';
import { AddUnresolvedDialog } from '../../src/ui/addUnresolved';
import { CloseSettledDialog } from '../../src/ui/closeSettled';
import { ResolveDialog } from '../../src/ui/resolve';
import { IssuesListDialog } from '../../src/ui/issuesList';
import { ImportDialog } from '../../src/ui/qaImport';
import { ExportQaDialog } from '../../src/ui/transfer';
import { App } from '../../src/ui/app';
import { QaPage } from '../../src/ui/qa';
import { ConflictView } from '../../src/ui/conflict';
import { largeDeal, make } from '../app/dealKit';

/** What each wrapped app function does in place of the real one; unset, the real one runs. */
const swapped = vi.hoisted(() => {
  const plan: Record<string, ((...args: any[]) => unknown) | undefined> = {};
  const wrap = (module: Record<string, unknown>, names: string[]) => {
    const wrapped: Record<string, unknown> = { ...module };
    for (const name of names) {
      const real = module[name] as (...args: any[]) => unknown;
      wrapped[name] = (...args: any[]) => (plan[name] ?? real)(...args);
    }
    return wrapped;
  };
  return { plan, wrap };
});
const { plan } = swapped;
vi.mock('../../src/app/addUnresolved', async (original) =>
  swapped.wrap(await original(), ['prepareUnresolved', 'retryUnresolved', 'submitUnresolved']));
vi.mock('../../src/app/commands/closeSettled', async (original) =>
  swapped.wrap(await original(), ['closeSettledQuestions']));
vi.mock('../../src/app/settledView', async (original) =>
  swapped.wrap(await original(), ['settledPreview', 'settledChecklistAvailable']));
vi.mock('../../src/app/drafting', async (original) => swapped.wrap(await original(), ['keepResponseVersion']));
vi.mock('../../src/app/state', async (original) => swapped.wrap(await original(), ['qaKept']));
vi.mock('../../src/app/qaLog', async (original) => swapped.wrap(await original(), ['logOf']));
vi.mock('../../src/app/issuesList', async (original) =>
  swapped.wrap(await original(), ['readIssuesList', 'readPastedIssuesList', 'submitIssuesList']));
vi.mock('../../src/app/qaImport', async (original) =>
  swapped.wrap(await original(), ['loadQaImport', 'replaceQaImport', 'clearQaImport']));
vi.mock('../../src/app/transfer', async (original) => swapped.wrap(await original(), ['exportQuestions']));

const screens: HTMLDivElement[] = [];
const unhandled: unknown[] = [];
const noteUnhandled = (reason: unknown) => { unhandled.push(reason); };
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
  unhandled.length = 0;
  process.on('unhandledRejection', noteUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', noteUnhandled);
  for (const name of Object.keys(plan)) delete plan[name];
  for (const screen of screens.splice(0)) {
    render(null, screen);
    screen.remove();
  }
});

/** `act` for work that returns a value, which `act` itself does not take. */
const inAct = (work: () => unknown) => act(async () => { await work(); });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const reject = (calls: { count: number }, name: string) => () => {
  calls.count++;
  return Promise.reject(new Error(`${name} rejected`));
};

async function mount(store: unknown, screen: preact.ComponentChild) {
  const host = document.createElement('div');
  document.body.append(host);
  screens.push(host);
  await act(() => render(<StoreContext.Provider value={store as never}>{screen}</StoreContext.Provider>, host));
  return host;
}
const button = (host: HTMLElement, selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
async function click(target: HTMLElement) {
  await inAct(() => target.click());
  await inAct(() => settle());
}

async function bigDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  expect(Object.keys(made.store.get().questions).length).toBeGreaterThanOrEqual(2000);
  return { store: made.store, dealId };
}

describe('Add all unresolved', () => {
  it('enables Add again when the service rejects, and Add works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const point = { key: 'gap:1', kind: 'gap', itemId: 'i1', what: 'Cap table', need: 'x', workstream: 'Legal',
      text: 'Please send the cap table' };
    plan.prepareUnresolved = async () => ({ ok: true, value: { points: [point], links: [], out: [] } });
    const calls = { count: 0 };
    plan.submitUnresolved = reject(calls, 'submitUnresolved');
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(button(host, '#au-go').disabled).toBe(false));
    await click(button(host, '#au-go'));
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(button(host, '#au-go').disabled).toBe(false);
    await click(button(host, '#au-go'));
    expect(calls.count).toBe(2);
    expect(button(host, '#au-go').disabled).toBe(false);
  });
});

describe('Add all unresolved, points that could not be drafted', () => {
  it('offers Retry again when the retry rejects, and Retry works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const left = { key: 'gap:2', kind: 'gap', itemId: 'i2', what: 'Leases', need: 'x', workstream: 'Real estate' };
    plan.prepareUnresolved = async () => ({ ok: true, value: { points: [], links: [], out: [left] } });
    const calls = { count: 0 };
    plan.retryUnresolved = reject(calls, 'retryUnresolved');
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#au-retry-out')).not.toBeNull());
    await click(button(host, '#au-retry-out'));
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    await click(button(host, '#au-retry-out'));
    expect(calls.count).toBe(2);
    expect(host.querySelector('#au-retry-out')).not.toBeNull();
  });
});

describe('Add all unresolved, a retry that fails', () => {
  it('shows the failure’s own text in the dialog’s error line', async () => {
    const { store, dealId } = await bigDeal();
    const left = { key: 'gap:2', kind: 'gap', itemId: 'i2', what: 'Leases', need: 'x', workstream: 'Real estate' };
    plan.prepareUnresolved = async () => ({ ok: true, value: { points: [], links: [], out: [left] } });
    plan.retryUnresolved = async () => ({ ok: false, error: { kind: 'failed', message: 'The model said no' } });
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#au-retry-out')).not.toBeNull());
    await click(button(host, '#au-retry-out'));
    expect(host.querySelector('#au-count')?.textContent).toBe('The model said no');
  });
});

describe('Close settled questions', () => {
  it('enables Close again when the service rejects, and Close works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const questions = Object.values(store.get().questions).slice(0, 2000);
    const close = questions.map((q) => ({ q, item: 'Item', where: 'p. 1' }));
    plan.settledChecklistAvailable = () => true;
    plan.settledPreview = () => ({ close, out: [], pickedIds: questions.map((q) => q.id) });
    const calls = { count: 0 };
    plan.closeSettledQuestions = reject(calls, 'closeSettledQuestions');
    const host = await mount(store, <CloseSettledDialog dealId={dealId} />);
    await vi.waitFor(() => expect(button(host, '#cs-go').disabled).toBe(false));
    await click(button(host, '#cs-go'));
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(button(host, '#cs-go').disabled).toBe(false);
    await click(button(host, '#cs-go'));
    expect(calls.count).toBe(2);
    expect(button(host, '#cs-go').disabled).toBe(false);
  });
});

describe('Resolve two versions', () => {
  it('enables Keep again when the service rejects, and Keep works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const question = Object.values(store.get().questions)[0]!;
    plan.qaKept = () => ({ response: 'The log’s reply' });
    plan.logOf = () => ({ last: { at: 'update-1' } });
    const calls = { count: 0 };
    plan.keepResponseVersion = reject(calls, 'keepResponseVersion');
    const host = await mount(store, <ResolveDialog dealId={dealId} questionId={question.id} />);
    await inAct(() => host.querySelector<HTMLElement>('[data-pick="log"]')!.click());
    const keep = () => host.querySelector<HTMLButtonElement>('.rsvdlg .btn.pri')!;
    expect(keep().disabled).toBe(false);
    await click(keep());
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(keep().disabled).toBe(false);
    await click(keep());
    expect(calls.count).toBe(2);
    expect(keep().disabled).toBe(false);
  });
});

/** A promise held until `release` or `fail` is called, for two calls that overlap. */
function held<T>() {
  let release!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, rejectIt) => {
    release = resolve;
    fail = rejectIt;
  });
  return { promise, release, fail };
}

const paste = async (host: HTMLElement, text: string) => {
  const box = host.querySelector<HTMLTextAreaElement>('#il-paste')!;
  box.value = text;
  await inAct(() => box.dispatchEvent(new Event('input', { bubbles: true })));
  await click(button(host, '#il-paste-next'));
};

describe('Issues list', () => {
  it('enables Import again when the read rejects, and the next read works', async () => {
    const { store, dealId } = await bigDeal();
    const calls = { count: 0 };
    plan.readPastedIssuesList = reject(calls, 'readPastedIssuesList');
    const host = await mount(store, <IssuesListDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#il-paste')).not.toBeNull());
    await paste(host, '1. Change of control\n2. Data room gaps');
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(host.querySelector('#il-line')?.textContent).not.toBe('Reading the list');
    delete plan.readPastedIssuesList;
    await click(button(host, '#il-paste-next'));
    await vi.waitFor(() => expect(host.querySelector('#il-go')).not.toBeNull());
    expect(button(host, '#il-go').disabled).toBe(false);
  });

  it('keeps the newer read marked when an overtaken read rejects', async () => {
    const { store, dealId } = await bigDeal();
    const first = held<never>();
    const second = held<never>();
    const reads = [first, second];
    plan.readPastedIssuesList = () => reads.shift()!.promise;
    plan.readIssuesList = () => reads.shift()!.promise;
    const host = await mount(store, <IssuesListDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#il-paste')).not.toBeNull());
    await paste(host, '1. Change of control');
    const input = host.querySelector<HTMLInputElement>('#il-file')!;
    const file = new File(['issues'], 'Issues list.pdf', { type: 'application/pdf' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await inAct(() => input.dispatchEvent(new Event('change', { bubbles: true })));
    first.fail(new Error('overtaken read rejected'));
    await inAct(() => settle());
    expect(host.querySelector('#il-line')?.textContent).toBe('Reading the list');
    second.fail(new Error('newer read rejected'));
    await inAct(() => settle());
    expect(host.querySelector('#il-line')?.textContent).not.toBe('Reading the list');
    expect(unhandled).toHaveLength(2);
  });

  it('enables Import again when the import rejects, and Import works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const calls = { count: 0 };
    plan.submitIssuesList = reject(calls, 'submitIssuesList');
    const host = await mount(store, <IssuesListDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#il-paste')).not.toBeNull());
    await paste(host, '1. Change of control\n2. Data room gaps');
    await vi.waitFor(() => expect(host.querySelector('#il-go')).not.toBeNull());
    await click(button(host, '#il-go'));
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(button(host, '#il-go').disabled).toBe(false);
    await click(button(host, '#il-go'));
    expect(calls.count).toBe(2);
    expect(button(host, '#il-go').disabled).toBe(false);
  });
});

const csvFile = () => new File(['Question,Response\nConfirm waiver,Executed\n'], 'Lender Q&A.csv',
  { type: 'text/csv' });
async function pickFile(host: HTMLElement) {
  const input = host.querySelector<HTMLInputElement>('#im-file')!;
  Object.defineProperty(input, 'files', { value: [csvFile()], configurable: true });
  await inAct(() => input.dispatchEvent(new Event('change', { bubbles: true })));
  await inAct(() => settle());
}
const readingLine = (host: HTMLElement) => host.textContent?.includes('Reading the file');

describe('Q&A import', () => {
  it('stops reading when the file read rejects, and the next file reads', async () => {
    const { store, dealId } = await bigDeal();
    const calls = { count: 0 };
    plan.loadQaImport = reject(calls, 'loadQaImport');
    const host = await mount(store, <ImportDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(readingLine(host)).toBe(false);
    delete plan.loadQaImport;
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
  });

  it('stops importing when keeping the file rejects, and the next file reads', async () => {
    const { store, dealId } = await bigDeal();
    const calls = { count: 0 };
    plan.replaceQaImport = reject(calls, 'replaceQaImport');
    const host = await mount(store, <ImportDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(host.querySelector<HTMLButtonElement>('.x[aria-label="Close"]')?.disabled).toBe(false);
    delete plan.replaceQaImport;
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
  });

  it('stops importing when Start over rejects, and Start over works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const host = await mount(store, <ImportDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
    const calls = { count: 0 };
    plan.clearQaImport = reject(calls, 'clearQaImport');
    const startOver = async () => {
      await click(button(host, '#im-restart'));
      await click(button(host, '#im-restart-ask-go'));
    };
    await startOver();
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(host.querySelector<HTMLButtonElement>('.x[aria-label="Close"]')?.disabled).toBe(false);
    await startOver();
    expect(calls.count).toBe(2);
  });
});

describe('Export', () => {
  it('enables Export again when the write rejects, and Export works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const calls = { count: 0 };
    plan.exportQuestions = reject(calls, 'exportQuestions');
    const host = await mount(store, <ExportQaDialog dealId={dealId} />);
    const go = () => host.querySelector<HTMLButtonElement>('.xfoot .btn.pri')!;
    expect(go().disabled).toBe(false);
    await click(go());
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(go().disabled).toBe(false);
    await click(go());
    expect(calls.count).toBe(2);
    expect(go().disabled).toBe(false);
  });
});

describe('Export, a failed write', () => {
  it('shows the failure’s own text after the usual sentence, and offers Retry', async () => {
    const { store, dealId } = await bigDeal();
    plan.exportQuestions = async () => ({ ok: false, error: { kind: 'failed', message: 'disk full' } });
    const host = await mount(store, <ExportQaDialog dealId={dealId} />);
    const go = () => host.querySelector<HTMLButtonElement>('.xfoot .btn.pri')!;
    await click(go());
    expect(host.querySelector('.xfoot .err')?.textContent).toBe('Couldn’t build the export: disk full');
    expect(go().textContent).toBe('Retry');
  });
});

describe('Start-up failure', () => {
  it('enables Retry again when retrying the start rejects', async () => {
    const { store } = make();
    (store as unknown as { bootFailed(error: unknown): void }).bootFailed({ kind: 'failed', message: 'Offline' });
    const calls = { count: 0 };
    store.retryBoot = reject(calls, 'retryBoot') as never;
    const screen = document.createElement('div');
    document.body.append(screen);
    screens.push(screen);
    await act(() => render(<App store={store} />, screen));
    const retry = () => button(screen, '#boot-retry');
    await click(retry());
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(retry().disabled).toBe(false);
    await click(retry());
    expect(calls.count).toBe(2);
  });
});

function SaveForm({ saveKey, onSettle }: { saveKey: string; onSettle: (outcome: string) => void }) {
  const out = useSaveOut(saveKey, onSettle);
  useLayoutEffect(() => {
    formSend = out.send;
  }, [out.send]);
  return <button type="button" id="save-form" disabled={out.busy}>Save</button>;
}
let formSend: (save: () => Promise<string>) => Promise<void>;

describe('The save hook', () => {
  it('ends busy when the save rejects, rethrows, and the next save works', async () => {
    const host = await mount({} as never, <SaveForm saveKey="stuck-send" onSettle={() => {}} />);
    const sent = formSend(() => Promise.reject(new Error('save rejected')));
    await inAct(() => sent.catch(() => {}));
    await expect(sent).rejects.toThrow('save rejected');
    expect(button(host, '#save-form').disabled).toBe(false);
    await inAct(() => formSend(async () => 'saved'));
    expect(button(host, '#save-form').disabled).toBe(false);
  });

  it('ends busy on a form reopened over a save that then rejects', async () => {
    const running = held<string>();
    const pending = sendSave('stuck-reopen', () => running.promise);
    const handled = pending!.catch(() => {});
    const host = await mount({} as never, <SaveForm saveKey="stuck-reopen" onSettle={() => {}} />);
    expect(button(host, '#save-form').disabled).toBe(true);
    running.fail(new Error('save rejected'));
    await inAct(() => handled);
    await inAct(() => settle());
    expect(button(host, '#save-form').disabled).toBe(false);
    expect(unhandled).toHaveLength(0);
  });
});

/** A store whose dispatch rejects, counting the calls: a command whose reload step throws instead of failing. */
function rejectingDispatch(store: any) {
  const calls = { count: 0 };
  store.dispatch = reject(calls, 'dispatch');
  return calls;
}

describe('Add question', () => {
  it('lets the next click add a question when the command rejects', async () => {
    const { store, dealId } = await bigDeal();
    const calls = rejectingDispatch(store);
    const host = await mount(store, <QaPage dealId={dealId} />);
    await click(button(host, '#qa-add'));
    await click(button(host, '#qa-add'));
    expect(calls.count).toBe(2);
    expect(unhandled).toHaveLength(2);
  });
});

describe('Keep a version of a clash', () => {
  it('enables Keep again when the command rejects, and Keep works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const question = Object.values(store.get().questions)[0] as any;
    const version = (id: string, from: string) => ({ id, by: 'A', from, at: '2026-11-09T16:00:00.000Z',
      data: question, raw: question });
    const conflict = { kind: 'question' as const, id: question.id, dealId,
      versions: [version('v1', 'PC A'), version('v2', 'PC B')] };
    const calls = rejectingDispatch(store);
    const host = await mount(store, <ConflictView conflict={conflict} />);
    await click(host.querySelector<HTMLElement>('[data-version="v1"]')!);
    await click(button(host, '.cfl-keep'));
    expect(calls.count).toBe(1);
    expect(unhandled).toHaveLength(1);
    expect(button(host, '.cfl-keep').disabled).toBe(false);
    await click(button(host, '.cfl-keep'));
    expect(calls.count).toBe(2);
  });
});
