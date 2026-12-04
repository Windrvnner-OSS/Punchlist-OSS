// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act } from 'preact/test-utils';
import { windowCatalog } from '../../src/app/windowCatalog';
import { importKey, keepImport, keptImport } from '../../src/app/keptImports';
import { failRecoveryWrite, operationWrite, recoveryApp, recoveryDeal } from '../app/recoveryKit';
import { clickAndWaitForImportIdle, waitForImportView } from './qaImportTestActions';
import {
  interruptedImport, openImport, openRecoveryApp, preparedImport, retryInterruptedImport,
} from './qaImportRecoveryFixture';

const receiptSteps = ['ImportQuestions', 'KeepQaLog', 'RecordQaLogExport'] as const;

it('an ordinary open restores the mapping edited after Retry', async () => {
  const { app, dealId, key } = await interruptedImport();
  await app.store.boot();
  try {
    const screen = await retryInterruptedImport(app);
    const response = () => screen.querySelector<HTMLSelectElement>('select[data-immap=response]')!;
    await act(() => {
      response().value = '1';
      response().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(keptImport(key)?.choices).toMatchObject({ mapping: { response: 1 } });
    await act(() => screen.querySelector<HTMLButtonElement>('.imdlg .x')!.click());
    await act(() => app.store.ui({ dialog: { kind: 'importQa', dealId } }));
    await waitForImportView(screen, () => Boolean(response()));
    expect(response().value).toBe('1');
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});

it('refuses a retained Import when the actor changes during the step journal lookup', async () => {
  const { app } = await interruptedImport();
  await app.store.boot();
  const screen = await retryInterruptedImport(app);
  const list = app.repo.list.bind(app.repo);
  let reads = 0;
  const journal = vi.spyOn(app.repo, 'list').mockImplementation(async (...args) => {
    const result = await list(...args);
    if (args[0] === 'op' && ++reads === 2) {
      const user = app.store.get().user;
      if (!user) throw new Error('Expected sign-in');
      user.name = 'Replacement actor';
    }
    return result;
  });
  const writes = vi.spyOn(app.repo, 'transaction');
  try {
    await clickAndWaitForImportIdle(screen, '#im-go');
    expect(screen.textContent).toContain('The saved import is no longer available');
    expect(writes).not.toHaveBeenCalled();
  } finally {
    journal.mockRestore();
    writes.mockRestore();
    app.store.closing();
    await app.repo.close();
  }
});

it.each(receiptSteps)('a stale form cannot submit a replacement at the %s stage', async (command) => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const key = importKey.qa(dealId);
  await preparedImport(app, dealId);
  const initial = await openImport(app, dealId);
  const restore = failRecoveryWrite(app, (tx) =>
    operationWrite(tx, command, 'succeeded') || operationWrite(tx, command, 'failed'),
  'Step and settlement refused');
  try {
    await clickAndWaitForImportIdle(initial, '#im-go');
    expect(app.store.interruptedOps()[0]?.command).toBe(command);
    restore();
    const screen = await openImport(app, dealId);
    const retained = keptImport(key)!;
    const submission = { ...retained.submission as object, key: 'qa-import:replacement' };
    keepImport(key, { submission });
    const writes = vi.spyOn(app.repo, 'transaction');
    try {
      await clickAndWaitForImportIdle(screen, '#im-go');
      expect(screen.textContent).toContain('The saved import is no longer available');
      expect(writes).not.toHaveBeenCalled();
      expect(keptImport(key)).toEqual({ ...retained, submission });
    } finally {
      writes.mockRestore();
    }
  } finally {
    restore();
    app.store.closing();
    await app.repo.close();
  }
});

it('opens one Discard preview for two clicks before the first preview returns', async () => {
  const { app } = await interruptedImport();
  await app.store.boot();
  const catalog = windowCatalog(app.store);
  const dispatch = vi.fn(catalog.dispatch);
  const screen = await openRecoveryApp(app, { ...catalog, dispatch });
  try {
    const discard = [...screen.querySelectorAll<HTMLButtonElement>('.intop button')]
      .find((button) => button.textContent === 'Discard')!;
    await act(async () => {
      discard.click();
      discard.click();
      await Promise.all(dispatch.mock.results.map(({ value }) => value));
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#ask-keep')).not.toBeNull();
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});
