// @vitest-environment jsdom
// A screen's busy flag ends when the app function it awaited rejects: the control is enabled again, the same action
// works on the next click, and a newer call's flag is kept (#1633).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { useLayoutEffect } from 'preact/hooks';
import './keptTextSession';
import { clickAndWaitForImportIdle, SelectedQaImport } from './qaImportTestActions';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { importKey, initializeKeptImports, keepImport, keptImport, keptImportsReady } from '../../src/app/keptImports';
import { sendSave } from '../../src/app/saveOut';
import { windowCatalog } from '../../src/app/windowCatalog';
import { StoreContext } from '../../src/ui/hooks';
import { useSaveOut } from '../../src/ui/saveOut';
import { AddUnresolvedDialog } from '../../src/ui/addUnresolved';
import { CloseSettledDialog } from '../../src/ui/closeSettled';
import { ResolveDialog } from '../../src/ui/resolve';
import { ExportQaDialog } from '../../src/ui/transfer';
import { App } from '../../src/ui/app';
import { QaPage } from '../../src/ui/qa';
import { ConflictView } from '../../src/ui/conflict';
import { fail, resultValue } from '../../src/domain/result';
import { largeDeal, make } from '../app/dealKit';
import { twoVersions } from '../app/qaLogAppFixture';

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
vi.mock('../../src/app/windowCloseSettledView', async (original) =>
  swapped.wrap(await original(), ['submitWindowCloseSettled']));
vi.mock('../../src/app/settledView', async (original) =>
  swapped.wrap(await original(), ['settledPreview', 'settledChecklistAvailable']));
vi.mock('../../src/app/drafting', async (original) => swapped.wrap(await original(), ['keepResponseVersion']));
vi.mock('../../src/app/issuesList', async (original) =>
  swapped.wrap(await original(), ['readIssuesList', 'readPastedIssuesList', 'submitIssuesList']));
vi.mock('../../src/app/qaImport', async (original) =>
  swapped.wrap(await original(), ['loadQaImport', 'replaceQaImport', 'clearQaImport']));
vi.mock('../../src/app/transfer', async (original) => swapped.wrap(await original(), ['exportQuestions']));

const screens: HTMLDivElement[] = [];
// Four tests inject a rejection no port can produce, and only check that the busy mark ends; their rethrow is
// ignored here, not asserted: 'Close settled' (submitWindowCloseSettled), 'Resolve two versions' (keepResponseVersion)
// and 'Keep a version of a clash' (store.dispatch) all end in Store.dispatch, which turns a throw into a failed result
// (store.ts:381 and :396), and 'Start-up failure' (retryBoot) ends in Store.boot, which catches its own failures
// (StoreBoot). Every rejection a port can produce is tested at the port, with its text shown.
const ignoreRejection = () => {};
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
  process.on('unhandledRejection', ignoreRejection);
});
afterEach(() => {
  process.off('unhandledRejection', ignoreRejection);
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

/** Makes `target[name]` reject, counting the calls, so the screen meets what a real port would do. */
function rejectingPort<T extends object>(target: T, name: keyof T & string) {
  const calls = { count: 0 };
  (target as Record<string, unknown>)[name] = reject(calls, name);
  return calls;
}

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
    const calls = rejectingPort(store.services.ai, 'checklist');
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(button(host, '#au-go').disabled).toBe(false));
    await click(button(host, '#au-go'));
    const afterFirst = calls.count;
    expect(afterFirst).toBeGreaterThan(0);
    expect(host.querySelector('#au-count')?.textContent).toBe('checklist rejected');
    expect(button(host, '#au-go').disabled).toBe(false);
    await click(button(host, '#au-go'));
    expect(calls.count).toBeGreaterThan(afterFirst);
    expect(button(host, '#au-go').disabled).toBe(false);
  });
});

describe('Add all unresolved, points that could not be drafted', () => {
  it('offers Retry again when the retry rejects, and Retry works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const left = { key: 'gap:2', kind: 'gap', itemId: 'i2', what: 'Leases', need: 'x', workstream: 'Real estate' };
    plan.prepareUnresolved = async () => ({ ok: true, value: { points: [], links: [], out: [left] } });
    const calls = rejectingPort(store.services.ai, 'phrase');
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#au-retry-out')).not.toBeNull());
    await click(button(host, '#au-retry-out'));
    expect(calls.count).toBe(1);
    expect(host.querySelector('#au-why')?.getAttribute('title')).toBe('phrase rejected');
    await click(button(host, '#au-retry-out'));
    expect(calls.count).toBe(2);
    expect(host.querySelector('#au-retry-out')).not.toBeNull();
  });
});

describe('Add all unresolved, a retry that fails', () => {
  it('shows the failure’s own text on the count line, keeps Retry, and raises no alert', async () => {
    const { store, dealId } = await bigDeal();
    const left = { key: 'gap:2', kind: 'gap', itemId: 'i2', what: 'Leases', need: 'x', workstream: 'Real estate' };
    plan.prepareUnresolved = async () => ({ ok: true, value: { points: [], links: [], out: [left] } });
    plan.retryUnresolved = async () => ({ ok: false, error: { kind: 'failed', message: 'The model said no' } });
    const host = await mount(store, <AddUnresolvedDialog dealId={dealId} />);
    await vi.waitFor(() => expect(host.querySelector('#au-retry-out')).not.toBeNull());
    await click(button(host, '#au-retry-out'));
    expect(host.querySelector('#au-why')?.getAttribute('title')).toBe('The model said no');
    expect(host.querySelector('#au-count.err, [role=alert]')).toBeNull();
    expect(host.querySelector('#au-retry-out')).not.toBeNull();
    const cleared = (preview: unknown) => ({ ...(preview as object), out: [] });
    plan.retryUnresolved = async () => ({ ok: true, value: cleared });
    await click(button(host, '#au-retry-out'));
    expect(host.querySelector('#au-retry-out')).toBeNull();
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
    plan.submitWindowCloseSettled = reject(calls, 'submitWindowCloseSettled');
    store.ui({ dialog: { kind: 'closeSettled', dealId } });
    const host = await mount(store, <CloseSettledDialog dealId={dealId} />);
    await vi.waitFor(() => expect(button(host, '#cs-go').disabled).toBe(false));
    await click(button(host, '#cs-go'));
    expect(calls.count).toBe(1);
    expect(button(host, '#cs-go').disabled).toBe(false);
    await click(button(host, '#cs-go'));
    expect(calls.count).toBe(2);
    expect(button(host, '#cs-go').disabled).toBe(false);
  });
});

describe('Resolve two versions', () => {
  it('enables Keep again when the service rejects, and Keep works on the next click', async () => {
    const { store, dealId, q } = await twoVersions();
    const question = q();
    const calls = { count: 0 };
    plan.keepResponseVersion = reject(calls, 'keepResponseVersion');
    const host = await mount(store, <ResolveDialog dealId={dealId} questionId={question.id} />);
    await inAct(() => host.querySelector<HTMLElement>('[data-pick="log"]')!.click());
    const keep = () => host.querySelector<HTMLButtonElement>('.rsvdlg .btn.pri')!;
    expect(keep().disabled).toBe(false);
    await click(keep());
    expect(calls.count).toBe(1);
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

async function mountIssues(store: ReturnType<typeof make>['store'], dealId: string) {
  const host = await mount(store, <App store={store} />);
  await inAct(async () => {
    const opened = await windowCatalog(store).dispatch({ name: 'OpenIssuesImport', input: { dealId } });
    expect(opened.ok).toBe(true);
  });
  return host;
}

describe('Issues list', () => {
  it('enables Import again when the read rejects, and the next read works', async () => {
    const { store, dealId } = await bigDeal();
    const attach = store.services.docs.attach;
    const calls = rejectingPort(store.services.docs, 'attach');
    const host = await mountIssues(store, dealId);
    await vi.waitFor(() => expect(host.querySelector('#il-paste')).not.toBeNull());
    await paste(host, '1. Change of control\n2. Data room gaps');
    expect(calls.count).toBe(1);
    expect(host.querySelector('#il-line')?.textContent).not.toBe('Reading the list');
    expect(host.textContent).toContain('Couldn’t read the pasted list: attach rejected');
    store.services.docs.attach = attach;
    await click(button(host, '#il-paste-next'));
    await vi.waitFor(() => expect(host.querySelector('#il-go')).not.toBeNull());
    expect(button(host, '#il-go').disabled).toBe(false);
  });

  it('keeps the newer read marked when an overtaken read rejects', async () => {
    const { store, dealId } = await bigDeal();
    const first = held<never>();
    const second = held<never>();
    const reads = [first, second];
    store.services.docs.attach = () => reads.shift()!.promise;
    const host = await mountIssues(store, dealId);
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
  });

  it('enables Import again when the import rejects, and Import works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const host = await mountIssues(store, dealId);
    await vi.waitFor(() => expect(host.querySelector('#il-paste')).not.toBeNull());
    await paste(host, '1. Change of control\n2. Data room gaps');
    await vi.waitFor(() => expect(host.querySelector('#il-go')).not.toBeNull());
    const repo = store.services.repo;
    const transaction = repo.transaction;
    const findingsBefore = Object.keys(store.get().findings).length;
    const calls = rejectingPort(repo, 'transaction');
    await click(button(host, '#il-go'));
    expect(calls.count).toBe(1);
    expect(button(host, '#il-go').disabled).toBe(false);
    repo.transaction = transaction;
    await inAct(() => button(host, '#il-go').click());
    await vi.waitFor(() => {
      expect(host.querySelector('#il-go'), host.querySelector('#il-line')?.textContent ?? '').toBeNull();
    });
    expect(Object.keys(store.get().findings)).toHaveLength(findingsBefore + 2);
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
/** A send that did not finish leaves a submission with the kept file: the next read or clear must release it. */
function keepSubmission(dealId: string) {
  const key = importKey.qa(dealId);
  const kept = keptImport(key) as { table: unknown; choices: unknown };
  keepImport(key, { submission: { key: 'qa-import:one', table: kept.table, choices: kept.choices, rows: [] } });
}
const readingLine = (host: HTMLElement) => host.textContent?.includes('Reading the file');

describe('Q&A import', () => {
  it('stops reading when the file read rejects, and the next file reads', async () => {
    const { store, dealId } = await bigDeal();
    const read = store.services.sheets.read;
    const calls = rejectingPort(store.services.sheets, 'read');
    store.ui({ dialog: { kind: 'importQa', dealId } });
    const host = await mount(store, <SelectedQaImport />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    expect(calls.count).toBe(1);
    expect(readingLine(host)).toBe(false);
    expect(host.textContent).toContain('Could not read Lender Q&A.csv: read rejected');
    store.services.sheets.read = read;
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
  });

  it('stops importing and says why when keeping the file rejects, and the next file reads', async () => {
    const { store, dealId } = await bigDeal();
    store.ui({ dialog: { kind: 'importQa', dealId } });
    const host = await mount(store, <SelectedQaImport />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
    keepSubmission(dealId);
    await click(button(host, '#im-back'));
    const read = store.services.repo.list;
    const calls = rejectingPort(store.services.repo, 'list');
    await pickFile(host);
    expect(calls.count).toBe(1);
    expect(host.textContent).toContain('list rejected');
    expect(host.querySelector<HTMLButtonElement>('.x[aria-label="Close"]')?.disabled).toBe(false);
    store.services.repo.list = read;
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
  });

  it('stops importing and says why when Start over rejects, and Start over works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    store.ui({ dialog: { kind: 'importQa', dealId } });
    const host = await mount(store, <SelectedQaImport />);
    await vi.waitFor(() => expect(host.querySelector('#im-file')).not.toBeNull());
    await pickFile(host);
    await vi.waitFor(() => expect(host.querySelector('#im-go')).not.toBeNull());
    keepSubmission(dealId);
    const calls = rejectingPort(store.services.repo, 'list');
    const startOver = async () => {
      await click(button(host, '#im-restart'));
      await clickAndWaitForImportIdle(host, '#im-restart-ask-go');
    };
    await startOver();
    expect(calls.count).toBe(1);
    expect(host.textContent).toContain('list rejected');
    expect(host.querySelector<HTMLButtonElement>('.x[aria-label="Close"]')?.disabled).toBe(false);
    await startOver();
    expect(calls.count).toBe(2);
  });
});

describe('Export', () => {
  it('enables Export again when the write rejects, and Export works on the next click', async () => {
    const { store, dealId } = await bigDeal();
    const calls = rejectingPort(store.services.sheets, 'write');
    const host = await mount(store, <ExportQaDialog dealId={dealId} />);
    const go = () => host.querySelector<HTMLButtonElement>('.xfoot .btn.pri')!;
    expect(go().disabled).toBe(false);
    await click(go());
    expect(calls.count).toBe(1);
    expect(host.querySelector('.xfoot .err')?.textContent).toBe('Couldn’t build the export: write rejected');
    expect(go().disabled).toBe(false);
    await click(go());
    expect(calls.count).toBe(2);
    expect(go().disabled).toBe(false);
  });
});

describe('Export, a failed write', () => {
  it('shows the failure’s own text after the usual sentence, and offers Retry', async () => {
    const { store, dealId } = await bigDeal();
    store.services.fs.save = async () => { throw new Error('disk full'); };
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
    store.services.session.load = async () => fail({ kind: 'failed', message: 'Offline' });
    await store.boot();
    const calls = { count: 0 };
    store.retryBoot = reject(calls, 'retryBoot') as never;
    const screen = document.createElement('div');
    document.body.append(screen);
    screens.push(screen);
    await act(() => render(<App store={store} />, screen));
    const retry = () => button(screen, '#boot-retry');
    await click(retry());
    expect(calls.count).toBe(1);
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
  });
});

/** A repository whose write rejects, counting the calls: a command whose write throws instead of failing. */
const rejectingWrite = (store: any) => rejectingPort(store.services.repo, 'transaction');

describe('Add question', () => {
  it('lets the next click add a question when the command rejects', async () => {
    const { store, dealId } = await bigDeal();
    const calls = rejectingWrite(store);
    const host = await mount(store, <QaPage dealId={dealId} />);
    await click(button(host, '#qa-add'));
    await click(button(host, '#qa-add'));
    expect(calls.count).toBe(2);
  });
});

describe('Keep a version of a clash', () => {
  it('enables Keep again after a refused write when both versions are unchanged', async () => {
    const { store, dealId } = await bigDeal();
    const repo = store.services.repo;
    const [question] = Object.values(store.get().questions);
    const peer = { ...question, text: 'A different question version' };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: question.id, data: peer, expectedRev: question.rev, beside: true }],
    }));
    await store.retryDeal(dealId);
    const conflict = store.get().conflicts[question.id];
    const kept = conflict.versions.find((version) => version.data && 'text' in version.data &&
      version.data.text === peer.text)!;
    const host = await mount(store, <ConflictView conflict={conflict} />);
    await click(host.querySelector<HTMLElement>(`[data-version="${kept.id}"]`)!);
    const keep = () => button(host, '.cfl-keep');
    await vi.waitFor(() => expect(keep().disabled).toBe(false));
    const transact = repo.transaction.bind(repo);
    const refused = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ resolves }) => resolves?.length)) {
        return fail({ kind: 'unreachable', message: 'Share unavailable' });
      }
      return transact(tx);
    });
    try {
      await click(keep());
      expect(store.get().conflicts[question.id]).toBeDefined();
      expect(store.get().ui.toasts.at(-1)?.glyph).toBe('warn');
      await vi.waitFor(() => expect(keep().disabled).toBe(false));
    } finally {
      refused.mockRestore();
    }
    await click(keep());
    await vi.waitFor(() => expect(store.get().conflicts[question.id]).toBeUndefined());
    expect(store.get().questions[question.id].text).toBe(peer.text);
  });
});
