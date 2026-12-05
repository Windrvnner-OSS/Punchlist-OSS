/**
 * Attach: index a file into a deal and offer it with the next message of the
 * conversation it was added in. Each attachment is bound to that conversation at
 * the moment it was added; nothing here reads the current route.
 *
 * Attaching changes no record.
 */
import { createNoticeIntent } from './noticeIntents';
import { commandBusy } from './actionKeys';
import type { Store } from './store';
import { settled } from './settled';
import type { Attachment } from './state';
import { AttachmentRecovery, recoveredAttachmentSource, type RecoveredSource } from './attachmentRecovery';
import { control } from '../control';
import { fail, notFound, ok, type Result } from '../domain/result';

/** how many files can go with one message: as many documents as one model call is given */
const MAX_UPLOAD_FILES = control.limits.docsPerCall;
const WAITING_FOR_ATTACHMENTS = 'Still attaching — send when it finishes';

type AttachmentTarget = Pick<Attachment, 'dealId' | 'findingId' | 'conv'>;
const retryTargets = new WeakMap<object, AttachmentTarget>();
const ATTACHMENT_UNAVAILABLE = 'This attachment is unavailable';
const attachmentUnavailable = () => fail(notFound(ATTACHMENT_UNAVAILABLE));

/** A failed attachment no longer has a chip to move when its deal is recovered (#745). */
function offerAttachmentRetry(store: Store, target: AttachmentTarget, file: File) {
  const action: { label: string; intentId: string } = createNoticeIntent(store, 'Retry', 'local', async (_r, live) => {
    const destination = retryTargets.get(action) ?? target;
    // Keep the notice at capacity. An ended window or sign-in discards the late upload (#745).
    if (!attachmentRoom(store, destination, 1)) return commandBusy();
    await Promise.all(startAttachments(store, destination, [file], live));
    return ok({ kind: 'action', data: null });
  });
  retryTargets.set(action, target);
  const dealName = store.get().deals[target.dealId]?.name;
  const destination = dealName ? ` to ${dealName}` : '';
  store.toast(`Couldn’t attach ${file.name}${destination} ·`, 'warn', action);
}

function attachmentRoom(store: Store, target: AttachmentTarget, count: number) {
  const room = Math.max(0, MAX_UPLOAD_FILES - queuedAttachments(store.get(), target.conv).length);
  if (count > room) {
    store.toast(`${count - room} not attached: ${MAX_UPLOAD_FILES} files is the most for one message`, 'warn');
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

/** Starts window composer uploads. Hosted ask uses AttachChatFile (#1739). */
export function startAttachments(
  store: Store, target: AttachmentTarget, files: File[], current = () => true, scopeCurrent = () => true,
) {
  const room = attachmentRoom(store, target, files.length);
  const stillInScope = (destination: AttachmentTarget) =>
    uploadScopeCurrent(store, target, destination, scopeCurrent);
  return files.slice(0, room).map((file) => {
    let retryTarget: AttachmentTarget = target;
    // #745: A pending chip can move to a recovered deal before its upload is refused.
    const result = attachOne(store, target, file, current, stillInScope, (chip) => { retryTarget = chip; });
    return store.track(result.then((outcome) => {
      if (!outcome.ok && outcome.error.kind === 'failed' && current() && stillInScope(retryTarget)) {
        offerAttachmentRetry(store, retryTarget, file);
      }
    }));
  });
}

const removeAttachment = (store: Store, id: string) =>
  store.ui((ui) => ({ attachments: ui.attachments.filter((attachment) => attachment.id !== id) }));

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
  for (const toast of store.get().ui.toasts) {
    const action = toast.action;
    if (!action) continue;
    const target = retryTargets.get(action);
    if (target) retryTargets.set(action, movedAttachment(target, ids));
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
const dealCopied = (store: Store, dealId: string) =>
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

const queuedAttachments = (state: { ui: { attachments: Attachment[] } }, key: string) =>
  state.ui.attachments.filter((chip) => chip.conv === key);
