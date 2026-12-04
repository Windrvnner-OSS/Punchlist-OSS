// @vitest-environment jsdom
// An "Append as New" import lists a row that repeats a question, leaves it out, and adds it when told (#1676).
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { clickAndWaitForImportIdle, SelectedQaImport } from './qaImportTestActions';
import { StoreContext } from '../../src/ui/hooks';
import { keepImport, importKey, keptImportsReady } from '../../src/app/keptImports';
import { readImportBytes } from '../../src/app/transfer';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { holdRecoveryWrite, recoveryApp, recoveryDeal } from '../app/recoveryKit';

const EXISTING = 2000;
const REPEATED = 50;
const NEW = 20;

const textOf = (n: number) => `Question ${n}: does clause ${n} of the facility agreement bind the borrower`;
const rowFor = (n: number) => ({
  n, text: textOf(n), askedBy: 'Counsel', received: '', workstream: '', priority: '' as const,
  response: '', respondedBy: '', responded: '', status: '' as const,
});

/** The first 50 questions again, then 20 new ones. */
const csv = () => [
  'Question,Submitted by',
  ...Array.from({ length: REPEATED }, (_, i) => `${textOf(i + 1)},Counsel`),
  ...Array.from({ length: NEW }, (_, i) => `${textOf(EXISTING + i + 1)},Counsel`),
].join('\n');

const screens: HTMLDivElement[] = [];
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  for (const screen of screens.splice(0)) {
    render(null, screen);
    screen.remove();
  }
});

/** The import dialog on a deal of 2,000 questions, with the file above kept as an Append as New. */
async function dialog() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  await keptImportsReady;
  const rows = Array.from({ length: EXISTING }, (_, i) => rowFor(i + 1));
  expect((await app.store.dispatch(ImportQuestions, { dealId, mode: 'append', rows })).ok).toBe(true);
  const read = await readImportBytes(app.store, 'Q&A.csv', Uint8Array.from(new TextEncoder().encode(csv())));
  if (!read.ok) throw new Error(read.error.message);
  const choices = {
    mapping: read.value.mapping, path: null, mode: 'append', answered: false, makeLog: false, touched: true,
  };
  keepImport(importKey.qa(dealId), { table: read.value, choices });
  const screen = document.createElement('div');
  document.body.append(screen);
  screens.push(screen);
  await act(() => {
    app.store.ui({ dialog: { kind: 'importQa', dealId } });
    render(<StoreContext.Provider value={app.store}><SelectedQaImport /></StoreContext.Provider>, screen);
  });
  await vi.waitFor(() => expect(screen.querySelector('#im-go')).not.toBeNull());
  return { app, dealId, screen, get: <T extends Element>(id: string) => screen.querySelector<T>(id)! };
}

describe('an Append as New import of a file whose first rows are questions the deal already has', () => {
  it('lists those rows, counts only the new ones, and says how many it leaves out', async () => {
    const { get, screen } = await dialog();
    expect(screen.querySelectorAll('#im-duplicates tbody tr')).toHaveLength(REPEATED);
    expect(get('#im-duplicates').textContent).toContain('Q1: Question 1:');
    expect(get('#im-line').textContent).toContain(`${NEW} new`);
    expect(get('#im-line').textContent).toContain(`${REPEATED} rows already there left out`);
  });

  it('adds a row the person adds anyway, and only that one', async () => {
    const { app, dealId, get, screen } = await dialog();
    await act(() => get<HTMLButtonElement>('#im-duplicates [data-accept]').click());
    expect(screen.querySelectorAll('#im-duplicates tbody tr')).toHaveLength(REPEATED - 1);
    expect(get('#im-line').textContent).toContain(`${NEW + 1} new`);
    await clickAndWaitForImportIdle(screen, '#im-go');
    expect(dealQuestions(app.store.get(), dealId)).toHaveLength(EXISTING + NEW + 1);
  });

  it('locks the displayed duplicate choices while the import writes', async () => {
    const { app, dealId, get } = await dialog();
    const write = holdRecoveryWrite(app, (tx) => tx.writes.some(({ kind }) => kind === 'question'));
    await act(() => get<HTMLButtonElement>('#im-go').click());
    await write.entered;
    try {
      expect(get<HTMLButtonElement>('#im-duplicates [data-accept]').disabled).toBe(true);
    } finally {
      await act(() => write.release());
    }
    await vi.waitFor(() => expect(dealQuestions(app.store.get(), dealId)).toHaveLength(EXISTING + NEW));
  });

  it('shows no such list in a merge, which matches those rows to their questions', async () => {
    const { get, screen } = await dialog();
    await act(() => get<HTMLButtonElement>('[data-immode="merge"]').click());
    expect(screen.querySelector('#im-duplicates')).toBeNull();
  });
});
