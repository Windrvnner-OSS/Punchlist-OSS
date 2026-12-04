/**
 * A notice's Undo, and what becomes of the notice when the Undo cannot run (#957). The notice goes when Undo is
 * pressed. Signed out, it comes back to stay until it is used after sign-in or dismissed. A refusal that can clear
 * (storage full, the folder out of reach) puts it back with its Undo for the usual time, to be tried again once there
 * is room. A refusal for good leaves it gone. The UI shows the notice and its button; this file decides. The
 * signed-out rule, `keepUntilSignedIn`, is shared with a failed save's Retry in the store.
 */
import { fail, notFound, signedOut, type Failure, type Result } from '../domain/result';
import type { Plan } from './command';
import type { Store } from './store';
import { windowCatalog, type WindowCatalog } from './windowCatalog';
import type { State } from './state';
import { showReopenedQaImport } from './qaImport';
import type { ActionOutcome } from './dispatchCatalog';
import { commandBusy } from './actionKeys';
import { settled } from './settled';

type Notice = State['ui']['toasts'][number];
type NoticeAction = Notice['action'];
type UndoNotice = Pick<Notice, 'id' | 'text' | 'glyph' | 'action' | 'cut' | 'dealIds'>;

type Notices = Pick<State['ui'], 'toasts'>;

/** The visible stack, oldest to newest. Sticky notices can outlast their place in the stack. */
export function shownNotices(ui: Notices): Notice[] {
  return ui.toasts.slice(-3);
}

/** The newest notice with an operation to undo, including a sticky one still in the store. */
export function latestUndoNotice(ui: Notices): Notice | undefined {
  for (let index = ui.toasts.length - 1; index >= 0; index--) {
    const notice = ui.toasts[index];
    if (notice.action?.opId) return notice;
  }
  return undefined;
}

/**
 * Replace the names of the deals a notice carries by id (`dealIds`) with their display forms, the longest name first
 * so a name inside another's is not cut out of it. A deal the notice does not carry is never touched, whatever its
 * name.
 * The notice keeps the original text for its tooltip.
 */
export function replaceNoticeDealNames(
  s: Pick<State, 'deals'>, notice: Pick<Notice, 'text' | 'dealIds'>, displayName: (name: string) => string,
) {
  const names = (notice.dealIds ?? []).flatMap((id) => s.deals[id]?.name ?? []);
  let text = notice.text;
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    text = text.split(name).join(displayName(name));
  }
  return text;
}

/** Undo refusals that can clear, so the notice comes back with its Undo to try again. */
const CAN_CLEAR: ReadonlySet<string> = new Set(['storageFull', 'unreachable']);

function keepNoticeAfter(result: { error: Failure; keepNotice?: boolean }) {
  if (result.keepNotice) return true;
  const { error } = result;
  return CAN_CLEAR.has(error.kind) || error.kind === 'failed'
    || (error.kind === 'rejected' && error.reason === 'busy');
}

/**
 * Signed out, nothing can run: says so, and shows the notice again with its action, to stay until it is used after
 * sign-in or dismissed (it would otherwise go after `Store.TOAST_MS`). Returns whether it was signed out.
 */
export function keepUntilSignedIn(
  store: Store, text: string, glyph: Notice['glyph'], action: NoticeAction, shown: Pick<Notice, 'cut' | 'dealIds'> = {},
): boolean {
  const signedOut = store.readOnly();
  if (!signedOut) return false;
  store.toast(signedOut, 'warn');
  store.toast(text, glyph, action, true, undefined, shown.cut, shown.dealIds);
  return true;
}

export type NoticeWork = (
  retry: (opId: string) => Promise<Result<ActionOutcome>>, live: () => boolean,
) => Promise<Result<ActionOutcome> & { keepNotice?: boolean }>;

type NoticeIntent = {
  actor: string | undefined;
  scope: 'actor' | 'window';
  running: boolean;
  run: NoticeWork;
  local: boolean;
};

// #1739: An opaque intent is usable only while its notice and actor still belong to the window.
export class NoticeIntents {
  private readonly intents = new Map<string, NoticeIntent>();

  constructor(private readonly store: Store) {}

  createLocal(label: string, work: () => Result<ActionOutcome>, scope: NoticeIntent['scope'] = 'actor') {
    return this.register(label, async () => work(), true, scope);
  }

  create(label: string, run: NoticeWork) {
    return this.register(label, run, false);
  }

  private register(label: string, run: NoticeWork, local: boolean, scope: NoticeIntent['scope'] = 'actor') {
    const intentId = globalThis.crypto.randomUUID();
    this.intents.set(intentId, { actor: this.store.get().user?.name, run, local, scope, running: false });
    return { label, intentId };
  }

  prune(notices: Notice[]) {
    const visible = new Set(notices.map(({ action }) => action?.intentId));
    for (const id of this.intents.keys()) {
      if (!visible.has(id)) this.intents.delete(id);
    }
  }

  async run(intentId: string, retry: Parameters<NoticeWork>[0], live: () => boolean) {
    const intent = this.intents.get(intentId);
    const state = this.store.get();
    const notice = state.ui.toasts.find(({ action }) => action?.intentId === intentId);
    if (!live() || !intent || !notice || (intent.scope === 'actor' && intent.actor !== state.user?.name)) {
      return fail(notFound('The notice action is no longer available'));
    }
    if (intent.running) return commandBusy();
    if (!intent.local && notice.action?.label === 'Retry'
      && keepUntilSignedIn(this.store, notice.text, notice.glyph, notice.action)) {
      return fail(signedOut(this.store.readOnly()!));
    }
    intent.running = true;
    try {
      const result = await settled(() => intent.run(retry, live));
      if (result.ok || !keepNoticeAfter(result)) this.intents.delete(intentId);
      if (!result.ok) this.store.toast(result.error.message, 'warn');
      return result;
    } finally {
      intent.running = false;
    }
  }
}

// #1739: The notice stays available while a retryable failure or another click owns the intent.
async function runNoticeIntent(store: Store, catalog: WindowCatalog, intentId: string) {
  const result = await catalog.dispatch({ name: 'RunNotice', input: { intentId } });
  if (!result.ok) return keepNoticeAfter(result) ? 'keep' : 'dismiss';
  if (result.value.kind === 'qaImportReopened') showReopenedQaImport(store, result.value);
  return result.value.kind === 'reloadWindow' ? 'reload' : 'dismiss';
}

export function noticeActions(store: Store, catalog: WindowCatalog) {
  const run = async (t: Notice, onReload?: () => void) => {
    const act = t.action;
    if (act?.opId) {
      void undoFromNotice(store, t, catalog);
      return;
    }
    if (act?.intentId) {
      const outcome = await runNoticeIntent(store, catalog, act.intentId);
      if (outcome === 'keep') return;
      await dismiss(t);
      if (outcome === 'reload') onReload?.();
      return;
    }
    act?.run?.();
    await dismiss(t);
  };
  const dismiss = async ({ id, kept }: Notice) => {
    if (!kept) {
      store.hideToast(id);
      return;
    }
    const result = await catalog.dispatch({ name: 'DismissNotice', input: { noticeId: id } });
    if (!result.ok) store.toast(result.error.message, 'warn');
  };
  return { run, dismiss };
}

/** A notice's Undo, pressed or reached with Ctrl Z. */
export async function undoFromNotice(
  store: Store, notice: UndoNotice, catalog: WindowCatalog = windowCatalog(store),
): Promise<void> {
  // #1739: Hide the notice before the panel that Undo changes takes focus.
  void catalog.dispatch({ name: 'DismissNotice', input: { noticeId: notice.id } });
  const opId = notice.action?.opId;
  if (!opId) return;   // only a notice with an Undo comes here; its callers check
  if (keepUntilSignedIn(store, notice.text, notice.glyph, notice.action, notice)) return;
  const result = await catalog.dispatch({ name: 'Undo', input: { opId } });
  if (!result.ok && CAN_CLEAR.has(result.error.kind)) {
    store.toast(notice.text, notice.glyph, notice.action, false, undefined, notice.cut, notice.dealIds);
  }
}

/** Withdraw earlier Undo actions for deleted records or deals while leaving their notices visible. */
export function withdrawRemovedUndo(state: State, removes: Plan['removes']): Notice[] | undefined {
  const removed = new Set((removes ?? []).map(({ id }) => id));
  if (!removed.size) return;
  return state.ui.toasts.map((toast) => {
    const op = toast.action?.opId ? state.ops[toast.action.opId] : undefined;
    if (!op) return toast;
    const targets = [...op.targets, ...Object.keys(op.resultRevs ?? {})];
    const dealId = (op.input as { dealId?: string } | undefined)?.dealId ?? '';
    return targets.some((id) => removed.has(id)) || removed.has(dealId) ? { ...toast, action: undefined } : toast;
  });
}
