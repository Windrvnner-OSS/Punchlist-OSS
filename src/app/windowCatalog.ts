import type { WindowCloseSettledRequest } from './windowCloseSettled';
import type { WindowExportRequest } from './windowExport';
import type { WindowQaPanelRequest } from './windowQaPanel';
import type { WindowQaLogRequest } from './windowQaLog';
import type { WindowFolderRequest } from './windowFolders';
import type { WindowImportRequest } from './windowImports';
import { resolveProjection } from './resolveSelection';
import type { PreferenceRequest } from './windowPreferences';
import type { ProposalRequest } from './windowSuggestions';
import type { LifecycleRequest } from './windowLifecycle';
import { sameConfirmationTarget, type ConfirmationAnswer, type ConfirmationPreview } from './actionConfirmation';
import { createCatalogSession } from './dispatchCatalog';
import { importKey } from './keptImports';
import { fail, ok, type Failure } from '../domain/result';
import { type QaKept, type RetainedQaImportInput, qaSubmissionIdentity, submitQaImport } from './qaImport';
import type { ImportRow } from '../domain/importExport';
import type { WindowConversationRequest } from './windowConversationIntents';
import type { ComposerSubmission } from './windowComposerSend';
import type { ConversationFiles } from './windowConversationAttachments';
import type { WindowUnresolvedRequest } from './windowUnresolvedChoices';
import type { WindowDiligenceRequest } from './windowDiligenceIntents';
import type { DraftCheckpoint, WindowDraftRequest } from './windowDraftCheckpoints';
import { SharedFolderConnection, SignInConnection } from './connection';
import { connectedServices } from './installCatalog';
import type { WindowDealRead } from './actions/windowDealReads';
import type { WindowDealOperation } from './actions/windowDealOperations';
import type { WindowRecordRequest } from './windowRecordRequests';
import type { WindowStartupRequest } from './windowStartup';
import type { Store } from './store';
import { reportDraftRefusal } from './windowCheckpointOutcome';
import { folderAdmission } from './folderReplacement';
import { savePreferenceChange } from './localSettings';

type Session = ReturnType<typeof createCatalogSession>;
export type WindowRequest =
  | WindowRecordRequest
  | WindowDealOperation
  | WindowDealRead
  | WindowStartupRequest
  | LifecycleRequest
  | PreferenceRequest
  | ProposalRequest
  | {
    name: 'CheckSuggestion' | 'DismissSuggestion';
    input: { conversation: string; answerId: string; questionId: string };
  }
  | { name: 'SignInFromNotice'; input: Record<string, never> }
  | { name: 'Retry' | 'Undo' | 'DiscardOperation'; input: { opId: string } }
  | { name: 'RunNotice'; input: { intentId: string | undefined } }
  | { name: 'DismissNotice'; input: { noticeId: number } }
  | WindowConversationRequest
  | WindowDiligenceRequest
  | WindowUnresolvedRequest
  | WindowDraftRequest
  | { name: 'SubmitConversation'; input: ComposerSubmission }
  | { name: 'AttachConversationFiles'; input: ConversationFiles }
  | { name: 'SubmitRetainedQaImport'; input: RetainedQaImportInput }
  | { name: 'MakeDealMemo'; input: { dealId: string } }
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

type WindowView = Session & { resolveView: typeof resolveProjection };
const windows = new WeakMap<Store, WindowView>();
const retired = new WeakSet<Store>();

// #1739: The browser and Electron windows use an install-local session on their owning Store.
export function windowCatalog(store: Store): WindowCatalog & Pick<WindowView, 'hasReceipt' | 'resolveView'> {
  return owningSession(store);
}

function owningSession(store: Store): WindowView {
  let session = windows.get(store);
  if (!session) {
    session = {
      ...createCatalogSession(store, { kind: 'desktop', window: true }),
      resolveView: resolveProjection,
    };
    windows.set(store, session);
    if (retired.has(store)) session.dispose();
  }
  return session;
}

export function windowSetupServices(store: Store) {
  return connectedServices(store.services, owningSession(store).dispatch);
}

export function windowSetupForms(store: Store) {
  const { signin, place } = windowSetupServices(store);
  return {
    signIn: signin ? new SignInConnection(signin) : null,
    sharedFolder: place ? new SharedFolderConnection(place) : null,
  };
}

export async function approveWindowReceipt(
  catalog: WindowCatalog, receipt: string, retry?: { request: WindowRequest; previous: ConfirmationPreview },
) {
  const result = await catalog.confirm(receipt, { kind: 'approve' });
  if (result.ok || !retry) return { result };
  const { kind } = result.error;
  if (kind !== 'unreachable' && kind !== 'failed') return { result };
  const refreshed = await catalog.dispatch(retry.request);
  if (!refreshed.ok || refreshed.value.kind !== 'confirmation') return { result };
  if (sameConfirmationTarget(retry.previous, refreshed.value)) return { result, preview: refreshed.value };
  await catalog.confirm(refreshed.value.receipt, { kind: 'cancel' });
  return { result };
}

// A failed write can already have a notice with Retry. Keep that notice in front of the window.
export function windowApprovalFailure(store: Store) {
  const previous = store.get().ui.toasts.at(-1)?.id ?? 0;
  return (error: Failure) => {
    const reported = store.get().ui.toasts.some(({ id, text, more }) =>
      id > previous && (text === error.message || more === error.message));
    if (!reported) store.toast(error.message, 'warn');
  };
}

export function retireWindowCatalog(store: Store, preserved = false) {
  // #1739: A page restored from the back-forward cache still owns its mounted catalog.
  if (preserved) return;
  retired.add(store);
  windows.get(store)?.dispose();
}

/** The opening address keeps an explicit fold even if it first sees it during a bridged write. */
export function expandOpeningRailGroup(store: Store, group: string) {
  if (retired.has(store) || store.quiescing || folderAdmission(store)) return;
  savePreferenceChange(store, (current) => current.railOpen[group] === false
    ? {} : { railOpen: { ...current.railOpen, [group]: true } });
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
  if (input.durable && !outcome.ok) reportDraftRefusal(store, outcome.error);
  return outcome;
}

export async function commitWindowField(
  store: Store, request: Extract<WindowRequest, { base: string }>,
): Promise<import('../domain/result').Result<{ opId: string; unchanged?: boolean }>> {
  const result = await windowCatalog(store).dispatch(request);
  if (!result.ok) return result;
  if (result.value.kind !== 'command') {
    if (result.value.kind === 'confirmation') {
      await windowCatalog(store).confirm(result.value.receipt, { kind: 'cancel' });
    }
    return fail({ kind: 'rejected', message: 'The field was not saved' });
  }
  return ok({ opId: result.value.opId, unchanged: result.value.unchanged });
}


export function dealLayerFields(field: 'product' | 'sector' | 'technology', value: string) {
  switch (field) {
    case 'product': return { product: value };
    case 'sector': return { sector: value };
    case 'technology': return { technology: value };
  }
}
