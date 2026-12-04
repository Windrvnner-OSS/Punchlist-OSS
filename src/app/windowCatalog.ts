import type { ConfirmationAnswer } from './actionConfirmation';
import { createCatalogSession } from './dispatchCatalog';
import { importKey } from './keptImports';
import { fail, ok } from '../domain/result';
import { type QaKept, type RetainedQaImportInput, qaSubmissionIdentity, submitQaImport } from './qaImport';
import type { ImportRow } from '../domain/importExport';
import type { WindowConversationRequest } from './windowConversationIntents';
import type { ComposerSubmission } from './windowComposerSend';
import type { ConversationFiles } from './windowConversationAttachments';
import type { WindowUnresolvedRequest } from './windowUnresolvedChoices';
import type { WindowDiligenceRequest } from './windowDiligenceIntents';
import type { DraftCheckpoint, WindowDraftRequest } from './windowDraftCheckpoints';
import type { Store } from './store';

type Session = ReturnType<typeof createCatalogSession>;
type WindowRequest =
  | { name: 'Retry' | 'Undo' | 'DiscardOperation'; input: { opId: string } }
  | { name: 'RunNotice'; input: { intentId: string | undefined } }
  | { name: 'DismissNotice'; input: { noticeId: number } }
  | WindowConversationRequest
  | WindowDiligenceRequest
  | WindowUnresolvedRequest
  | WindowDraftRequest
  | { name: 'SubmitConversation'; input: ComposerSubmission }
  | { name: 'AttachConversationFiles'; input: ConversationFiles }
  | { name: 'CheckAnswer'; input: { dealId: string; question: string; answer: string } }
  | { name: 'SubmitRetainedQaImport'; input: RetainedQaImportInput };

export type WindowCatalog = {
  dispatch(request: WindowRequest): ReturnType<Session['dispatch']>;
  confirm(receipt: string, answer: ConfirmationAnswer): ReturnType<Session['confirm']>;
};

const windows = new WeakMap<Store, Session>();

// #1739: The browser and Electron windows use an install-local session on their owning Store.
export function windowCatalog(store: Store): WindowCatalog {
  let session = windows.get(store);
  if (!session) {
    session = createCatalogSession(store, { kind: 'desktop', window: true });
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

// #1739: The fresh-file workflow still owns its freshly prepared rows. A retained form sends only intent and choices.
export async function submitWindowQaImport(
  store: Store, dealId: string, current: QaKept, rows: ImportRow[], submission: string | undefined,
): ReturnType<typeof submitQaImport> {
  if (!submission) {
    if (qaSubmissionIdentity(importKey.qa(dealId))) {
      return fail({ kind: 'conflict', message: 'The saved import changed. Open it again before importing.' });
    }
    return submitQaImport(store, dealId, current, rows);
  }
  const { sheet, headerRow } = current.table;
  const result = await windowCatalog(store).dispatch({
    name: 'SubmitRetainedQaImport', input: { dealId, submission, sheet, headerRow, choices: current.choices },
  });
  if (!result.ok) return result;
  if (result.value.kind === 'qaImportRestore') {
    const { message, form } = result.value;
    return { ok: false, error: { kind: 'rejected', message }, restore: form };
  }
  return ok(undefined);
}

/** Stage the local draft in the owning session before returning to the editor. */
export async function checkpointWindowDraft(store: Store, input: DraftCheckpoint) {
  const outcome = await windowCatalog(store).dispatch({ name: 'CheckpointDraft', input });
  if (input.durable && !outcome.ok) store.toast(`Draft not saved: ${outcome.error.message}`, 'warn');
  return outcome;
}
