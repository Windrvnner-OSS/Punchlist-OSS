import { afterEach, beforeAll, expect, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { SelectedQaImport, waitForImportView } from './qaImportTestActions';
import { StoreContext } from '../../src/ui/hooks';
import type { WindowCatalog } from '../../src/app/windowCatalog';
import { App } from '../../src/ui/app';
import { importKey, keptImport, keepImport, keptImportsReady } from '../../src/app/keptImports';
import { readImportBytes } from '../../src/app/transfer';
import {
  copyRecoveryDisk, holdRecoveryWrite, operationWrite, recoveryApp, recoveryDeal, type RecoveryApp,
} from '../app/recoveryKit';

const screens: HTMLDivElement[] = [];
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
// Unmount inside act so effect cleanups run now, not on a timer that can fire after the test environment is gone.
afterEach(async () => {
  for (const screen of screens.splice(0)) {
    await act(() => render(null, screen));
    screen.remove();
  }
});

export async function preparedImport(app: RecoveryApp, dealId: string) {
  await keptImportsReady;
  const bytes = Uint8Array.from(new TextEncoder().encode(
    'Question,Submitted by,Custom answer\nConfirm waiver,Contoso,Executed\nConfirm consent,Fabrikam,Granted',
  ));
  const read = await readImportBytes(app.store, 'Lender Q&A.csv', bytes);
  if (!read.ok) throw new Error(read.error.message);
  const choices = {
    mapping: { text: 0, askedBy: 1, response: 2 }, path: '/synthetic/Lender Q&A.csv',
    mode: 'append', answered: true, makeLog: true, touched: true,
  };
  keepImport(importKey.qa(dealId), { table: read.value, choices });
  return { table: read.value, choices };
}

export async function openImport(app: RecoveryApp, dealId: string) {
  const screen = document.createElement('div');
  document.body.append(screen);
  screens.push(screen);
  await act(() => {
    app.store.ui({ dialog: { kind: 'importQa', dealId } });
    render(<StoreContext.Provider value={app.store}><SelectedQaImport /></StoreContext.Provider>, screen);
  });
  await vi.waitFor(() => expect(screen.innerHTML).toContain('id="im-go"'));
  expect(screen.querySelector<HTMLButtonElement>('#im-go')?.disabled).toBe(false);
  return screen;
}

export async function openRecoveryApp(app: RecoveryApp, catalog?: WindowCatalog) {
  const screen = document.createElement('div');
  document.body.append(screen);
  screens.push(screen);
  await act(() => render(<App store={app.store} catalog={catalog} />, screen));
  return screen;
}

export async function retryInterruptedImport(app: RecoveryApp) {
  const screen = await openRecoveryApp(app);
  const retry = screen.querySelector<HTMLButtonElement>('.intop .tundo');
  expect(retry?.textContent).toBe('Retry');
  await act(() => retry!.click());
  await waitForImportView(screen, () => screen.querySelector('#im-go') !== null);
  expect(Object.values(app.store.get().questions)).toHaveLength(0);
  expect(screen.querySelector('.intop-covered')).not.toBeNull();
  return screen;
}

export async function interruptedImport() {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  await preparedImport(app, dealId);
  const screen = await openImport(app, dealId);
  const hold = holdRecoveryWrite(app, (transaction) =>
    transaction.writes.some((write) => write.kind === 'question')
      && operationWrite(transaction, 'ImportQuestions', 'succeeded'));
  await act(() => screen.querySelector<HTMLButtonElement>('#im-go')!.click());
  await hold.entered;
  const disk = copyRecoveryDisk(app.saved);
  const key = importKey.qa(dealId);
  const retained = keptImport(key)!;
  hold.release();
  await vi.waitFor(() => expect(keptImport(key)).toBeUndefined());
  app.store.closing();
  await app.repo.close();
  keepImport(key, retained);
  return { app: recoveryApp(disk), dealId, key, retained };
}

