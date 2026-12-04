import type { z } from 'zod';
import type { SetFindingStatus } from './commands/findings';
import type { ConfirmationAnswer } from './actionConfirmation';
import { createCatalogSession } from './dispatchCatalog';
import type { RetainedQaImportInput } from './qaImport';
import type { WindowCloseSettledRequest } from './windowCloseSettled';
import type { WindowExportRequest } from './windowExport';
import type { WindowQaPanelRequest } from './windowQaPanel';
import type { WindowQaLogRequest } from './windowQaLog';
import type { WindowFolderRequest } from './windowFolders';
import type { WindowImportRequest } from './windowImports';
import type { Store } from './store';
import { resolveProjection } from './resolveSelection';

type Session = ReturnType<typeof createCatalogSession>;
type WindowRequest =
  | { name: 'Retry' | 'Undo' | 'DiscardOperation'; input: { opId: string } }
  | { name: 'RunNotice'; input: { intentId: string | undefined } }
  | { name: 'DismissNotice'; input: { noticeId: number } }
  | { name: 'SubmitRetainedQaImport'; input: RetainedQaImportInput }
  | { name: 'MakeDealMemo'; input: { dealId: string } }
  | { name: 'SetFindingStatus'; input: z.input<typeof SetFindingStatus.input> }
  | WindowCloseSettledRequest
  | WindowExportRequest
  | WindowQaLogRequest
  | WindowQaPanelRequest
  | WindowFolderRequest
  | WindowImportRequest;

export type WindowCatalog = {
  dispatch(request: WindowRequest): ReturnType<Session['dispatch']>;
  confirm(receipt: string, answer: ConfirmationAnswer): ReturnType<Session['confirm']>;
};

type WindowView = WindowCatalog & { resolveView: typeof resolveProjection };
const windows = new WeakMap<Store, Session & WindowView>();

// #1739: The browser and Electron windows use an install-local session on their owning Store.
export function windowCatalog(store: Store): WindowView {
  let session = windows.get(store);
  if (!session) {
    session = {
      ...createCatalogSession(store, { kind: 'desktop', window: true }),
      resolveView: resolveProjection,
    };
    windows.set(store, session);
  }
  return session;
}

export function retireWindowCatalog(store: Store, preserved = false) {
  // #1739: A page restored from the back-forward cache still owns its mounted catalog.
  if (preserved) return;
  windows.get(store)?.dispose();
  windows.delete(store);
}
