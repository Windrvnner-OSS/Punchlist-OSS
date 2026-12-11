import { randomUUID } from 'node:crypto';
import type { ConversationFolders } from './conversationDelivery';
import { compareLines, validConversationOrder } from './journalOrder';
import { PendingSaves } from './pendingSaves';
import { sealSave, type SealedSave } from './sealedSave';
import { SharedFolderAdapter } from './sharedFolderAdapter';
import { VerifiedSaveCache } from './verifiedSaveCache';

type Kind = 'check' | 'journal' | 'change';

function replayOrder(save: SealedSave) {
  const event = save.events[0];
  return {
    order: event && validConversationOrder(event.order) ? event.order : -Infinity,
    pc: event?.id ?? save.saveId,
  };
}

/** One shared-first stream. Private reservations set the counter floor but never enter replay. */
export class SharedFirstStream {
  private readonly adapter: SharedFolderAdapter;
  private readonly held = new Map<string, { sealed: SealedSave; error: unknown }>();
  private floor = 0;
  private opened = false;

  constructor(
    private readonly kind: Kind, private readonly scope: string, folders: ConversationFolders,
    ownsEffects?: ConstructorParameters<typeof SharedFolderAdapter>[2],
  ) {
    const binding = JSON.stringify([kind, scope, folders.binding]);
    const pending = new PendingSaves(folders.local, binding, binding);
    this.adapter = new SharedFolderAdapter(folders.shared, pending, ownsEffects,
      new VerifiedSaveCache(folders.local, binding), { kind, scope });
  }

  static refreshTogether(
    kind: Kind, streams: ReadonlyMap<string, SharedFirstStream>,
    discovery?: { folder: ConversationFolders['shared']; open: (scope: string) => SharedFirstStream },
  ) {
    const adapters = new Map(Array.from(streams, ([scope, stream]) => [scope, stream.adapter]));
    const opened = new Map(streams);
    const owners = discovery && { folder: discovery.folder, open: (scope: string) => {
      const stream = discovery.open(scope);
      opened.set(scope, stream);
      return stream.adapter;
    } };
    const { views, ...scan } = SharedFolderAdapter.pollTogether(kind, adapters, owners);
    return { ...scan, views: new Map(Array.from(views, ([scope, view]) => [scope, opened.get(scope)!.refresh(view)])) };
  }

  refresh(view = this.adapter.poll()) {
    const drafts = view.drafts.filter(({ sealed }) => this.matches(sealed));
    const pending = new Set(drafts.map(({ sealed }) => sealed.saveId));
    const records = view.records.filter((save) => this.matches(save) && !pending.has(save.saveId));
    for (const save of records) this.reserve(save);
    for (const draft of drafts) this.reserve(draft.sealed);
    this.opened = true;
    records.sort((first, second) => compareLines(replayOrder(first), replayOrder(second))
      || (first.sealedDigest < second.sealedDigest ? -1 : Number(first.sealedDigest !== second.sealedDigest)));
    return { ...view, records, drafts, readEvidence: this.adapter.readEvidence(), held: [...this.held.values()],
      incomplete: view.incomplete || this.held.size > 0 };
  }

  pollSave(id: string) {
    const view = this.refresh();
    const save = view.records.find(({ saveId }) => saveId === id);
    const draft = view.drafts.find(({ sealed }) => sealed.saveId === id);
    return { view, save: save && this.adapter.hasCommitReceipt(save) ? save : undefined, draft };
  }

  save(payload: Uint8Array | ((order: number) => Uint8Array)) {
    if (!this.opened) this.refresh();
    if (this.floor === Number.MAX_SAFE_INTEGER) throw new Error('Shared stream counter exhausted');
    const order = this.floor + 1;
    const bytes = typeof payload === 'function' ? payload(order) : payload;
    const sealed = sealSave(this.kind, this.scope, randomUUID(), [order], bytes);
    this.reserve(sealed);
    return this.place(sealed);
  }

  /** A round guard needs new verified events, not a replay or recovery pass after every model answer. */
  discover() {
    const records = this.adapter.discoverPublished(this.kind, () => false).filter((save) => this.matches(save));
    for (const save of records) this.reserve(save);
    return { records, evidence: this.adapter.readEvidence() };
  }

  dispatchEffect(
    id: string, effect: string, run: Parameters<SharedFolderAdapter['dispatchFollowUp']>[2], ready: () => boolean,
  ) {
    return this.adapter.dispatchFollowUp(id, effect, run, ready);
  }

  effectStatus(id: string, effect: string) {
    return this.adapter.effectStatus(id, effect);
  }

  retry(id: string) {
    const held = this.held.get(id);
    return held ? this.place(held.sealed) : this.adapter.checkNow(id);
  }

  private place(sealed: SealedSave) {
    try {
      const result = this.adapter.save(sealed);
      this.held.delete(sealed.saveId);
      return result;
    } catch (error) {
      this.held.set(sealed.saveId, { sealed, error });
      throw error;
    }
  }

  private matches(save: SealedSave) {
    return save.kind === this.kind && save.scope === this.scope;
  }

  private reserve(save: SealedSave) {
    if (this.matches(save)) this.floor = Math.max(this.floor, replayOrder(save).order);
  }
}
