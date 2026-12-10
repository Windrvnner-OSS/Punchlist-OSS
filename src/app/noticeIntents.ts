import { samePerson } from '../domain/names';
import { fail, notFound, ok, signedOut, type Failure, type Result } from '../domain/result';
import type { Store } from './store';
import type { ActionOutcome } from './dispatchCatalog';
import type { State } from './state';
import { commandBusy } from './actionKeys';
import { settled } from './settled';

type Notice = State['ui']['toasts'][number];
const CAN_CLEAR: ReadonlySet<string> = new Set(['storageFull', 'unreachable']);

function keepNoticeAfter(result: { error: Failure; keepNotice?: boolean }) {
  if (result.keepNotice) return true;
  const { error } = result;
  return CAN_CLEAR.has(error.kind) || error.kind === 'failed'
    || (error.kind === 'rejected' && error.reason === 'busy');
}


export type NoticeWork = (
  retry: (opId: string) => Promise<Result<ActionOutcome>>, live: () => boolean,
) => Promise<Result<ActionOutcome> & { keepNotice?: boolean }>;

type NoticeSignIn = 'local' | 'modelService';
type NoticeIntent = {
  actor: string | undefined;
  running: boolean;
  signIn: NoticeSignIn;
  run: NoticeWork;
};

const noticeRegistries = new WeakMap<Store, NoticeIntents>();

export function noticeIntentsFor(store: Store): NoticeIntents {
  const current = noticeRegistries.get(store);
  if (current) return current;
  const registry = new NoticeIntents(store);
  noticeRegistries.set(store, registry);
  return registry;
}

export function noticeEffect(
  store: Store, label: string, signIn: NoticeSignIn, effect: () => void | Promise<unknown>,
) {
  return noticeIntentsFor(store).create(label, signIn, async () => {
    await effect();
    return ok({ kind: 'action', data: null });
  });
}

// #1739: An opaque intent is usable only while its notice and actor still belong to this Store.
export class NoticeIntents {
  private readonly intents = new Map<string, NoticeIntent>();

  constructor(private readonly store: Store) {}

  create(label: string, signIn: NoticeSignIn, run: NoticeWork) {
    return this.register(label, signIn, run);
  }

  createLocal(label: string, work: () => Result<ActionOutcome>) {
    return this.register(label, 'local', async () => work());
  }

  private register(label: string, signIn: NoticeSignIn, run: NoticeWork) {
    const intentId = globalThis.crypto.randomUUID();
    this.intents.set(intentId, { actor: this.store.get().user?.name, run, signIn, running: false });
    return { label, intentId };
  }

  /** The notice stays for its words, but no longer offers an action that can run only once. */
  private withdrawAction(noticeId: number) {
    this.store.ui((ui) => ({
      toasts: ui.toasts.map((toast) => (toast.id === noticeId ? { ...toast, action: undefined } : toast)),
    }));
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
    if (!live() || !intent || !notice || !samePerson(intent.actor, state.user?.name)) {
      return fail(notFound('The notice action is no longer available'));
    }
    if (intent.running) return commandBusy();
    const unavailable = intent.signIn === 'modelService' ? this.store.readOnly() : null;
    if (unavailable) {
      this.store.toast(notice.text, notice.glyph, notice.action, true, notice.more, notice.cut, notice.dealIds);
      this.store.hideToast(notice.id);
      this.store.toast(unavailable, 'warn');
      return { ...fail(signedOut(unavailable)), keepNotice: true as const };
    }
    intent.running = true;
    try {
      const result = await settled(() => intent.run(retry, live));
      if (result.ok || !keepNoticeAfter(result)) {
        this.intents.delete(intentId);
        this.withdrawAction(notice.id);
      }
      // biome-ignore lint/plugin: render-error allowance, area PR 7
      if (!result.ok) this.store.toast(result.error.message, 'warn');
      return result;
    } finally {
      intent.running = false;
    }
  }
}
