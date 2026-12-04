// @vitest-environment jsdom
// The Q&A window uses the same matching behavior as other import callers.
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
const repeatedText = (index: number, suggestMatch: boolean) =>
  textOf(index + 1) + (suggestMatch && index === 0 ? '?' : '');
const csv = (suggestMatch: boolean) => [
  'Question,Submitted by',
  ...Array.from({ length: REPEATED }, (_, i) => `${repeatedText(i, suggestMatch)},Counsel`),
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

/** The import dialog on a deal of 2,000 questions, with the file above ready to import. */
async function dialog(suggestMatch = false) {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  await keptImportsReady;
  const rows = Array.from({ length: EXISTING }, (_, i) => rowFor(i + 1));
  expect((await app.store.dispatch(ImportQuestions, { dealId, rows })).ok).toBe(true);
  const bytes = Uint8Array.from(new TextEncoder().encode(csv(suggestMatch)));
  const read = await readImportBytes(app.store, 'Q&A.csv', bytes);
  if (!read.ok) throw new Error(read.error.message);
  const choices = {
    mapping: read.value.mapping, path: null, answered: false, makeLog: false, touched: true,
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

describe('an import of rows the deal already has', () => {
  it('shows the counts without the removed import choices or duplicate row', async () => {
    const { get, screen } = await dialog();
    expect(screen.querySelector('[data-immode]')).toBeNull();
    expect(screen.querySelector('#im-duplicates')).toBeNull();
    expect(get('#im-line').textContent).toContain(`${NEW} new · 0 existing will change`);
  });

  it('keeps the matched questions and adds only new rows', async () => {
    const { app, dealId, screen } = await dialog();
    const before = dealQuestions(app.store.get(), dealId);
    await clickAndWaitForImportIdle(screen, '#im-go');
    const after = dealQuestions(app.store.get(), dealId);
    expect(after).toHaveLength(EXISTING + NEW);
    expect(after.slice(0, EXISTING)).toEqual(before);
    expect(after.at(-1)).toMatchObject({ n: EXISTING + NEW, text: textOf(EXISTING + NEW) });
  });

  it('locks suggested matches while the import writes', async () => {
    const { app, dealId, get } = await dialog(true);
    const accept = () => get<HTMLButtonElement>('#im-suggest [data-accept]');
    expect(accept().disabled).toBe(false);
    const write = holdRecoveryWrite(app, (tx) => tx.writes.some(({ kind }) => kind === 'question'));
    await act(() => get<HTMLButtonElement>('#im-go').click());
    await write.entered;
    try {
      expect(accept().disabled).toBe(true);
    } finally {
      await act(() => write.release());
    }
    await vi.waitFor(() => expect(dealQuestions(app.store.get(), dealId)).toHaveLength(EXISTING + NEW + 1));
  });
});
