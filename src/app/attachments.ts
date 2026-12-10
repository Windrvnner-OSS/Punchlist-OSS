import type { Store } from './store';
import { settled } from './settled';
import { AttachmentRecovery, recoveredAttachmentSource, type RecoveredSource } from './attachmentRecovery';
import { ok, type Result } from '../domain/result';

const WAITING_FOR_ATTACHMENTS = 'Still attaching — send when it finishes';
const copiedFrom = new WeakMap<Store, Map<string, string>>();
const attachmentRecovery = new WeakMap<Store, AttachmentRecovery>();

/** Queue published file references when the repository recovers a deal (#744). */
export function followCopies(store: Store): () => void {
  const recovery = new AttachmentRecovery(store);
  attachmentRecovery.set(store, recovery);
  const stopRenames = store.onRenamed((ids) => {
    const deals = Object.entries(ids).filter(([was, now]) => was !== now && was.startsWith('d_'));
    if (!deals.length || !store.services.docs.carryAttached) return;
    const from = copiedFrom.get(store) ?? new Map<string, string>();
    copiedFrom.set(store, from);
    for (const [was, now] of deals) {
      from.set(now, was);
      void recovery.queue(was, now);
    }
  });
  return () => {
    stopRenames();
    recovery.stop();
    if (attachmentRecovery.get(store) === recovery) attachmentRecovery.delete(store);
    copiedFrom.delete(store);
  };
}

/** #744: An upload can publish under the original deal after its copy was made. */
export function carryPublishedUpload(store: Store, original: string): void {
  for (const [copy, source] of copiedFrom.get(store) ?? []) {
    if (source === original) void attachmentRecovery.get(store)?.queue(original, copy);
  }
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
    // biome-ignore lint/plugin: render-error allowance, area PR 8
    store.toast(readiness.error.message, 'warn');
    return false;
  }
  const missing = readiness.value;
  if (missing === 'recovering') {
    store.toast(WAITING_FOR_ATTACHMENTS, 'warn');
    return false;
  }
  if (!missing.length) return true;
  const names = [...new Set(files.filter((file) => missing.includes(file.docId)).map((file) => file.doc))];
  // Name a single missing file directly and keep the names of multiple missing files in the notice detail.
  const [only] = names;
  if (names.length === 1) {
    store.toast(`Couldn’t find ${only} — attach it again`, 'warn', undefined, false, undefined, only);
  } else {
    const text = `Couldn’t find ${names.length} files — attach them again`;
    store.toast(text, 'warn', undefined, false, names.join(', '));
  }
  return false;
}
