import type { PreferenceRequest } from './windowPreferences';
import type { ProposalRequest } from './windowSuggestions';
import type { LifecycleRequest } from './windowLifecycle';
import type { ConfirmationAnswer } from './actionConfirmation';
import { createCatalogSession } from './dispatchCatalog';
import { importKey } from './keptImports';
import { fail, ok } from '../domain/result';
import { type QaKept, type RetainedQaImportInput, qaSubmissionIdentity, submitQaImport } from './qaImport';
import type { ImportRow } from '../domain/importExport';
import { connectedServices } from './installCatalog';
import type { Store } from './store';
import { folderAdmission } from './folderReplacement';
import { savePreferenceChange } from './localSettings';

type Session = ReturnType<typeof createCatalogSession>;
type WindowRequest =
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
  | { name: 'SubmitRetainedQaImport'; input: RetainedQaImportInput };

export type WindowCatalog = {
  dispatch(request: WindowRequest): ReturnType<Session['dispatch']>;
  confirm(receipt: string, answer: ConfirmationAnswer): ReturnType<Session['confirm']>;
};

const windows = new WeakMap<Store, Session>();
const retired = new WeakSet<Store>();

// #1739: The browser and Electron windows use an install-local session on their owning Store.
export function windowCatalog(store: Store): WindowCatalog {
  return owningSession(store);
}

export function windowSetupServices(store: Store) {
  return connectedServices(store.services, owningSession(store).dispatch);
}

function owningSession(store: Store): Session {
  let session = windows.get(store);
  if (!session) {
    session = createCatalogSession(store, { kind: 'desktop', window: true });
    windows.set(store, session);
    if (retired.has(store)) session.dispose();
  }
  return session;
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
