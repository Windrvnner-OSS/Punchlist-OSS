/**
 * Attach: index a file into a deal and offer it with the next message of the
 * conversation it was added in. Each attachment is bound to that conversation at
 * the moment it was added; nothing here reads the current route.
 *
 * Attaching changes no record. On a finding, the file joins the finding's sources
 * only when the person says so (addToSources).
 */
import type { Store } from './store';
import { commandBusy } from './actionKeys';
import { settled } from './settled';
import type { Attachment } from './state';
import { AttachmentRecovery, recoveredAttachmentSource, type RecoveredSource } from './attachmentRecovery';
import { AttachDocumentToFinding } from './commands/findings';
import { hasTexts, keptDrafts } from './keptText';
import { control } from '../control';
import { fail, notFound, ok, type Result } from '../domain/result';

/** how many files can go with one message: as many documents as one model call is given */
export const MAX_ATTACHED = control.limits.docsPerCall;
const WAITING_FOR_ATTACHMENTS = 'Still attaching — send when it finishes';

export type AttachmentTarget = Pick<Attachment, 'dealId' | 'findingId' | 'conv'>;
const retryTargets = new WeakMap<Store, Map<string, AttachmentTarget>>();

function noticeTargets(store: Store) {
  const targets = retryTargets.get(store) ?? new Map<string, AttachmentTarget>();
  retryTargets.set(store, targets);
  const visible = new Set(store.get().ui.toasts.map(({ action }) => action?.intentId));
  for (const id of targets.keys()) {
    if (!visible.has(id)) targets.delete(id);
  }
  return targets;
}

const ATTACHMENT_UNAVAILABLE = 'This attachment is unavailable';
const attachmentUnavailable = () => fail(notFound(ATTACHMENT_UNAVAILABLE));

/** A failed attachment no longer has a chip to move when its deal is recovered (#745). */
function offerAttachmentRetry(store: Store, target: AttachmentTarget, file: File, actor?: string) {
  const targets = noticeTargets(store);
  const action = store.createNoticeIntent('Retry', async (_retry, live) => {
    const destination = targets.get(action.intentId);
    const current = () => live() && store.get().user?.name === actor && !store.readOnly();
    if (!destination || !current()) return attachmentUnavailable();
    if (!attachmentRoom(store, destination, 1)) return commandBusy();
    const result = await store.track(attachOne(store, destination, file, current));
    if (!result.ok) return result;
    return ok({ kind: 'action', data: null });
  });
  targets.set(action.intentId, target);
  const dealName = store.get().deals[target.dealId]?.name;
  const destination = dealName ? ` to ${dealName}` : '';
  store.toast(`Couldn’t attach ${file.name}${destination} ·`, 'warn', action);
}

function attachmentRoom(store: Store, target: AttachmentTarget, count: number) {
  const room = Math.max(0, MAX_ATTACHED - composerChips(store.get(), target.conv).length);
  if (count > room) {
    store.toast(`${count - room} not attached: ${MAX_ATTACHED} files is the most for one message`, 'warn');
  }
  return room;
}

let seq = 0;

async function attachOne(
  store: Store, target: AttachmentTarget, file: File, current: () => boolean,
  scopeCurrent: (target: AttachmentTarget) => boolean = () => true, beforeRefusal?: (chip: Attachment) => void,
) {
  const id = `a${Date.now().toString(36)}${seq++}`;
  const pending: Attachment = { ...target, id, name: file.name, state: 'pending' };
  store.ui((ui) => ({ attachments: [...ui.attachments, pending] }));
  const result = await settled(async () => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!current() || !scopeCurrent(target)) return attachmentUnavailable();
    return store.services.docs.attach(target.dealId, { name: file.name, bytes });
  });
  const chip = store.get().ui.attachments.find((attachment) => attachment.id === id);
  if (!chip) return attachmentUnavailable();
  const active = current();
  if (!active || !scopeCurrent(chip)) {
    removeAttachment(store, id);
    if (active && result.ok) store.toast(ATTACHMENT_UNAVAILABLE, 'warn');
    return attachmentUnavailable();
  }
  if (!result.ok) {
    beforeRefusal?.(chip);
    removeAttachment(store, id);
    return fail({ kind: 'failed', message: `Couldn’t attach ${file.name} · ${result.error.message}` });
  }
  const done: Attachment = { ...chip, ...result.value, state: 'done' };
  store.ui((ui) => ({ attachments: ui.attachments.map((attachment) => attachment === chip ? done : attachment) }));
  carryPublishedUpload(store, target.dealId, id);
  store.touchCached();
  return ok(undefined);
}

export function startAttachments(
  store: Store, target: AttachmentTarget, files: File[], current = () => true, scopeCurrent = () => true,
) {
  const actor = store.get().user?.name;
  const room = attachmentRoom(store, target, files.length);
  const stillInScope = (destination: AttachmentTarget) =>
    uploadScopeCurrent(store, target, destination, scopeCurrent);
  return files.slice(0, room).map((file) => {
    let retryTarget: AttachmentTarget = target;
    // #745: A pending chip can move to a recovered deal before its upload is refused.
    const result = attachOne(store, target, file, current, stillInScope, (chip) => { retryTarget = chip; });
    return store.track(result.then((outcome) => {
      if (!outcome.ok && outcome.error.kind === 'failed' && current() && stillInScope(retryTarget)) {
        offerAttachmentRetry(store, retryTarget, file, actor);
      }
    }));
  });
}

export async function attachFiles(store: Store, target: AttachmentTarget, files: File[]) {
  startAttachments(store, target, files);
}

/** The person adds an attached file to a finding's sources. */
export const addToSources = (store: Store, dealId: string, findingId: string, file: { doc: string; docId: string }) =>
  store.dispatch(AttachDocumentToFinding, { dealId, findingId, doc: file.doc, docId: file.docId }, { idempotencyKey: `src-${findingId}-${file.docId}` });
export const removeAttachment = (store: Store, id: string) => store.ui((ui) => ({ attachments: ui.attachments.filter((a) => a.id !== id) }));

type KeptAttachment = Required<Pick<Attachment, 'id' | 'name' | 'dealId' | 'conv' | 'doc' | 'docId'>> & {
  findingId?: string;
};
const hasFields = hasTexts('id', 'name', 'dealId', 'conv', 'doc', 'docId');
const isKept = (value: unknown): value is KeptAttachment =>
  hasFields(value) && ['string', 'undefined'].includes(typeof (value as { findingId?: unknown }).findingId);
let keptAttachments: Map<string, KeptAttachment> | undefined;

/** Only finished uploads are kept. The file itself is already saved with the deal or conversation (#60). */
function keptOf({ id, name, dealId, findingId, conv, state, doc, docId }: Attachment): KeptAttachment | null {
  if (state !== 'done' || !doc || !docId) return null;
  return { id, name, dealId, conv, doc, docId, ...(findingId ? { findingId } : {}) };
}

function keepOnly(kept: Map<string, KeptAttachment>, attachments: Attachment[]) {
  const done = new Map<string, KeptAttachment>();
  for (const attachment of attachments) {
    const record = keptOf(attachment);
    if (record) done.set(record.id, record);
  }
  for (const id of [...kept.keys()]) {
    if (!done.has(id)) kept.delete(id);
  }
  // A file moved to a deal's recovered copy keeps its current conversation and document reference (#117).
  for (const [id, record] of done) {
    if (JSON.stringify(kept.get(id)) !== JSON.stringify(record)) kept.set(id, record);
  }
}

/** Restores unsent files and keeps the saved references in step with the composer. */
export function keepAttachments(store: Pick<Store, 'get' | 'ui' | 'subscribe'>): () => void {
  const kept = keptAttachments ??= keptDrafts('composer-files', isKept);
  const have = new Set(store.get().ui.attachments.map((attachment) => attachment.id));
  const back = [...kept.values()]
    .filter((attachment) => !have.has(attachment.id))
    .map((attachment): Attachment => ({ ...attachment, state: 'done' }));
  if (back.length) store.ui((ui) => ({ attachments: [...ui.attachments, ...back] }));
  let seen: Attachment[] = [];
  const sync = () => {
    const now = store.get().ui.attachments;
    if (now === seen) return;
    seen = now;
    keepOnly(kept, now);
  };
  sync();
  return store.subscribe(sync);
}

/** each copy's deleted deal by the copy's id, while the app runs: a file attached as a copy is made is carried later */
const copiedFrom = new WeakMap<Store, Map<string, string>>();
const attachmentRecovery = new WeakMap<Store, AttachmentRecovery>();

/** An upload that finished after the chip moved published under the original deal (#744). */
function carryPublishedUpload(store: Store, original: string, id: string) {
  const copy = store.get().ui.attachments.find((chip) => chip.id === id)?.dealId;
  if (copy && copy !== original) void attachmentRecovery.get(store)?.queue(original, copy);
}

/** The attachment, moved to the copy's ids when its deal was kept as a copy; else as it was. */
function movedAttachment<T extends AttachmentTarget>(attachment: T, ids: Record<string, string>): T {
  const dealId = ids[attachment.dealId];
  if (!dealId) return attachment;
  const conv = attachment.conv.split(':').map((part) => ids[part] ?? part).join(':');
  const findingId = attachment.findingId ? ids[attachment.findingId] ?? attachment.findingId : undefined;
  return { ...attachment, dealId, conv, ...(findingId ? { findingId } : {}) };
}

function moveRetryTargets(store: Store, ids: Record<string, string>) {
  const targets = noticeTargets(store);
  for (const [intent, target] of targets) {
    targets.set(intent, movedAttachment(target, ids));
  }
}

/**
 * A deal deleted on another PC has been kept here as a copy (#117). Files attached and not yet sent follow their
 * conversation to the copy, as its typed text does (renameKept), and the files attached on the deal become the copy's.
 */
export function followCopies(store: Store): () => void {
  const recovery = new AttachmentRecovery(store);
  attachmentRecovery.set(store, recovery);
  const stopRenames = store.onRenamed((ids) => {
    // the deal's own id among its records' (a deal's id starts d_), whether or not the copy has loaded yet
    const deals = Object.entries(ids).filter(([was, now]) => was !== now && was.startsWith('d_'));
    if (!deals.length) return;
    moveRetryTargets(store, ids);
    store.ui((ui) => ({ attachments: ui.attachments.map((attachment) => movedAttachment(attachment, ids)) }));
    const from = copiedFrom.get(store) ?? new Map<string, string>();
    copiedFrom.set(store, from);
    for (const [was, now] of deals) {
      from.set(now, was);
      if (store.services.docs.carryAttached) void recovery.queue(was, now);
    }
  });
  return () => {
    stopRenames();
    recovery.stop();
    if (attachmentRecovery.get(store) === recovery) attachmentRecovery.delete(store);
  };
}

/** Whether a deal has been kept here as a copy (deleted on another PC) while the app runs. */
export const dealCopied = (store: Store, dealId: string) =>
  [...(copiedFrom.get(store)?.values() ?? [])].includes(dealId);

function uploadScopeCurrent(
  store: Store, target: AttachmentTarget, destination: AttachmentTarget, scopeCurrent: () => boolean,
) {
  if (destination.dealId === target.dealId) return scopeCurrent();
  // #745: A chip already moved by recovery belongs to the copy, including its Retry if the upload fails.
  return copiedFrom.get(store)?.get(destination.dealId) === target.dealId && !dealCopied(store, destination.dealId);
}

/** Of these documents of a deal, those this PC can't send now. A file attached as a copy was made is carried first. */
export async function unsendableOf(
  store: Store, dealId: string, docIds: string[],
): Promise<Result<string[] | 'recovering'>> {
  const docs = store.services.docs;
  if (!docs.unsendable || !docIds.length) return ok([]);
  const recovery = attachmentRecovery.get(store);
  const hadCarry = recovery?.waiting(dealId);
  await recovery?.run(dealId);
  const first = await settled(() => docs.unsendable!(dealId, docIds));
  if (first.ok && !first.value.length) return first;
  if (recovery?.waiting(dealId)) return ok('recovering');
  if (!first.ok || hadCarry || !docs.carryAttached || !recovery) return first;
  return carryFromRecoveredSource(store, recovery, dealId, first.value);
}

/** Carry the files of a copy made before this run from the deal it came from, then check again (#744). */
async function carryFromRecoveredSource(store: Store, recovery: AttachmentRecovery, dealId: string, missing: string[]) {
  const known = copiedFrom.get(store)?.get(dealId);
  const found: RecoveredSource = known ? { state: 'found', id: known } : await recoveredAttachmentSource(store, dealId);
  // A lookup that could not be made says nothing about the files: try again later rather than call them missing.
  if (found.state === 'unknown') return ok('recovering' as const);
  if (found.state === 'none') return ok(missing);
  await recovery.queue(found.id, dealId);
  const again = await settled(() => store.services.docs.unsendable!(dealId, missing));
  if (recovery.waiting(dealId) && (!again.ok || again.value.length)) return ok('recovering' as const);
  return again;
}

/** Chips of these files show whether their file was found, so a person can see which to attach again (#671). */
function markMissing(store: Store, dealId: string, checked: string[], missing: string[]) {
  const marked = (attachment: Attachment): Attachment => {
    if (attachment.dealId !== dealId || !attachment.docId || !checked.includes(attachment.docId)) return attachment;
    const { missing: _was, ...rest } = attachment;
    return missing.includes(attachment.docId) ? { ...rest, missing: true } : rest;
  };
  store.ui((ui) => ({ attachments: ui.attachments.map(marked) }));
}

/**
 * Whether attached files can all go with a message (#671). When one can no longer be sent from this PC (its copy in
 * the shared folder was removed, or has not synced here yet), nothing is sent and a notice names it, rather than the
 * message going without it.
 */
export async function filesSendable(
  store: Store, dealId: string, files: { doc: string; docId: string }[], current = () => true,
) {
  const checked = files.map((file) => file.docId);
  const readiness = await unsendableOf(store, dealId, checked);
  if (!current()) return false;
  if (!readiness.ok) {
    store.toast(readiness.error.message, 'warn');
    return false;
  }
  const missing = readiness.value;
  if (missing === 'recovering') {
    store.toast(WAITING_FOR_ATTACHMENTS, 'warn');
    return false;
  }
  markMissing(store, dealId, checked, missing);
  if (!missing.length) return true;
  const names = [...new Set(files.filter((file) => missing.includes(file.docId)).map((file) => file.doc))];
  // one file is named, its name giving way when the line is too short; several are counted, and named on hover
  const [only] = names;
  if (names.length === 1) {
    store.toast(`Couldn’t find ${only} — attach it again`, 'warn', undefined, false, undefined, only);
  } else {
    const text = `Couldn’t find ${names.length} files — attach them again`;
    store.toast(text, 'warn', undefined, false, names.join(', '));
  }
  return false;
}

export const composerChips = (state: { ui: { attachments: Attachment[] } }, key: string) =>
  state.ui.attachments.filter((chip) => chip.conv === key);

type ReadyChip = Attachment & { doc: string; docId: string };

const readyChips = (chips: Attachment[]): ReadyChip[] =>
  chips.filter((chip): chip is ReadyChip => chip.state === 'done' && !!chip.doc && !!chip.docId);

export const sentChips = (store: Store, key: string) => readyChips(composerChips(store.get(), key));

/** Name any missing file before sending. */
async function filesOk(store: Store, chips: ReadyChip[], current: () => boolean) {
  for (const dealId of new Set(chips.map((chip) => chip.dealId))) {
    if (!(await filesSendable(store, dealId, chips.filter((chip) => chip.dealId === dealId), current))) return false;
  }
  return true;
}

const checking = new WeakMap<Store, Set<string>>();

export async function checkedComposerChips(
  store: Store, key: string, current = () => true, ownsChip = (_chip: Attachment) => true,
): Promise<ReadyChip[] | undefined> {
  const active = checking.get(store) ?? new Set<string>();
  checking.set(store, active);
  // A second Enter while checking this conversation's files sends nothing twice.
  if (active.has(key)) return;
  active.add(key);
  try {
    const checked = new Set<string>();
    while (current()) {
      const chips = composerChips(store.get(), key);
      if (!chips.every(ownsChip)) {
        store.toast('An attachment cannot be sent', 'warn');
        return;
      }
      if (chips.some((chip) => chip.state === 'pending')) {
        store.toast(WAITING_FOR_ATTACHMENTS, 'warn');
        return;
      }
      const ready = readyChips(chips);
      if (ready.length !== chips.length) {
        store.toast('An attachment cannot be sent', 'warn');
        return;
      }
      // A file which finished attaching during the previous check is checked too.
      const fresh = ready.filter((chip) => !checked.has(chip.id));
      if (!fresh.length) return ready;
      if (!await filesOk(store, fresh, current)) return;
      for (const chip of fresh) checked.add(chip.id);
    }
  } finally {
    active.delete(key);
  }
}

export async function chipsSendable(store: Store, key: string) {
  return !!await checkedComposerChips(store, key);
}
